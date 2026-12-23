-- Quiet areas: NIRIKSHA notices when an area that was reporting goes silent while conditions or
-- access get worse, and the four agents turn that into an explained recommendation for a person.
--
-- Silence alone never flags anything, and a flag is never treated as proof of danger or of safety.
-- An area is flagged only when ALL of these hold (niriksha_quiet_area_evidence):
--   - two or more citizen reports from the same place (locality and district) in the last 6 hours;
--   - none for 60 minutes or more (the policy guard quiet_minutes);
--   - an incident there is still open, and the last report does not say everyone is safe;
--   - and either a moderate-or-higher environmental risk recorded within 15 km in the last 6 hours,
--     or a blocked-road report or a team reporting "blocked" within 2 km.
-- The evidence lists what is known, what is not known ("whether people left or are cut off") and
-- what clears the flag.
--
-- The flow, all through the existing orchestrator and executor (no new agent):
--   worker tick -> niriksha_scan_quiet_areas -> event area.quiet_detected -> NIRIKSHA
--   NIRIKSHA  niriksha.flag_quiet_area    automatic: records the flag (information only)
--             -> event area.quiet -> TATPAR
--   TATPAR    tatpar.assess_quiet_area    automatic: significance of the information gap
--             -> event area.assessed -> RAKSHA, SANDESH
--   RAKSHA    raksha.suggest_area_check   escalation: a team suited to a check; nothing dispatched
--   SANDESH   sandesh.area_checkin        supervised: after a person approves, one in-app question
--                                         ("Are you and the people with you safe right now?") to
--                                         each earlier reporter. No SMS or email.
-- A new report from the area, or a check-in answer, marks the flag "heard from"; a person closes it.
-- The strictest of policy, global cap and agent switch still applies to every step.
--
-- New: table niriksha_quiet_areas (row security, staff read); niriksha_clarifications gains
-- quiet_area_id for check-ins; functions niriksha_quiet_area_evidence, niriksha_scan_quiet_areas,
-- agent_quiet_area_context, niriksha_close_quiet_area, niriksha_quiet_area_checkins,
-- niriksha_checkin_question; four execution policies and four routes. agent_check_guards and
-- agent_run_action are redefined from 20270104000100 with the new branches only;
-- companion_my_clarifications and companion_answer_clarification from 20270108000300 learn about
-- check-ins. Forward-only; no existing row changes.
begin;

create table public.niriksha_quiet_areas (
  id bigint generated always as identity primary key,
  place_key text not null,
  locality text not null,
  district text not null,
  latest_report_id text not null unique references public.sanket_reports(id) on delete cascade,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  evidence jsonb not null check (pg_catalog.jsonb_typeof(evidence) = 'object'),
  status text not null default 'open' check (status in ('open', 'heard_from', 'closed')),
  status_reason text,
  status_at timestamptz,
  closed_by uuid references public.user_profiles(id) on delete set null,
  significance text check (significance in ('high', 'moderate', 'low')),
  significance_reasons jsonb check (significance_reasons is null or pg_catalog.jsonb_typeof(significance_reasons) = 'array'),
  assessed_at timestamptz,
  flag_action_id uuid references public.agent_actions(id) on delete set null,
  flagged_at timestamptz not null default pg_catalog.now()
);
create index niriksha_quiet_areas_status on public.niriksha_quiet_areas (status, flagged_at desc);
alter table public.niriksha_quiet_areas enable row level security;
create policy niriksha_quiet_areas_staff_read on public.niriksha_quiet_areas for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
revoke all on table public.niriksha_quiet_areas from public, anon, authenticated;
grant select on public.niriksha_quiet_areas to authenticated;

-- Check-ins reuse the reporters' question table: a question is about a match review or a quiet area.
alter table public.niriksha_clarifications
  alter column candidate_id drop not null,
  add column quiet_area_id bigint references public.niriksha_quiet_areas(id) on delete cascade,
  add constraint niriksha_clarification_subject check (pg_catalog.num_nonnulls(candidate_id, quiet_area_id) = 1);
create unique index niriksha_clarification_checkin_once on public.niriksha_clarifications (quiet_area_id, report_id)
  where quiet_area_id is not null;

create function public.niriksha_checkin_question() returns text
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select 'We have not heard from your area for a while. Are you and the people with you safe right now?'::text
$$;

-- The evidence that an area went quiet, with p_report_id as its latest report; null when any
-- condition fails. Never writes.
create function public.niriksha_quiet_area_evidence(p_report_id text, p_quiet_minutes integer default 60) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  r public.sanket_reports%rowtype;
  k text;
  ids text[];
  n integer;
  first_at timestamptz;
  last_at timestamptz;
  latest text;
  clat double precision;
  clng double precision;
  trapped integer;
  incidents text[];
  risk jsonb;
  access jsonb;
  levels text[] := array['low', 'moderate', 'high', 'severe'];
begin
  select * into r from public.sanket_reports where id = p_report_id and origin_kind = 'user_submission';
  if not found then
    return null;
  end if;
  k := public.niriksha_place_key(r.locality);
  select array_agg(s.id order by s.created_at, s.id), count(*), min(s.created_at), max(s.created_at),
         avg(s.latitude), avg(s.longitude), max(s.people_trapped_count)
    into ids, n, first_at, last_at, clat, clng, trapped
  from public.sanket_reports s
  where s.origin_kind = 'user_submission'
    and s.simulation_run_id is not distinct from r.simulation_run_id
    and public.niriksha_place_key(s.locality) = k
    and lower(pg_catalog.btrim(s.district)) = lower(pg_catalog.btrim(r.district))
    and s.created_at >= pg_catalog.now() - interval '6 hours';
  if coalesce(n, 0) < 2 then
    return null;
  end if;
  select s.id into latest from public.sanket_reports s where s.id = any(ids) order by s.created_at desc, s.id desc limit 1;
  if latest <> p_report_id or last_at > pg_catalog.now() - pg_catalog.make_interval(mins => greatest(coalesce(p_quiet_minutes, 60), 1)) then
    return null;
  end if;
  -- The last word from the area says everyone is safe, or the report is closed: not a gap.
  if public.niriksha_all_safe_phrase(r.summary || ' ' || coalesce(r.details, '')) is not null
     or r.people_trapped_count = 0 or r.status in ('resolved', 'closed') then
    return null;
  end if;
  select array_agg(distinct m.incident_id) into incidents
  from public.niriksha_incident_reports m join public.niriksha_incidents i on i.id = m.incident_id
  where m.report_id = any(ids) and m.ended_at is null and i.status = 'open';
  if incidents is null then
    return null;
  end if;

  select pg_catalog.jsonb_build_object('level', ra.level, 'score', ra.score, 'reasons', ra.reasons,
      'source', o.source, 'kind', o.kind, 'assessedAt', ra.assessed_at,
      'distanceKm', case when o.latitude is not null and clat is not null
        then round(public.agent_haversine_km(clat, clng, o.latitude, o.longitude)::numeric, 1) end)
    into risk
  from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
  where ra.simulation_run_id is not distinct from r.simulation_run_id
    and ra.assessed_at >= pg_catalog.now() - interval '6 hours'
    and ra.level in ('moderate', 'high', 'severe')
    and ((o.latitude is not null and clat is not null and public.agent_haversine_km(clat, clng, o.latitude, o.longitude) <= 15)
      or ((o.latitude is null or clat is null) and lower(o.district) = lower(r.district)))
  order by array_position(levels, ra.level) desc, ra.assessed_at desc
  limit 1;

  select coalesce(pg_catalog.jsonb_agg(x order by x ->> 'at'), '[]'::jsonb) into access
  from (
    select pg_catalog.jsonb_build_object('kind', 'blocked_road_report', 'reportId', b.id, 'at', b.created_at,
      'summary', left(b.summary, 140)) as x
    from public.sanket_reports b
    where b.category = 'blocked_road' and b.origin_kind = 'user_submission'
      and b.simulation_run_id is not distinct from r.simulation_run_id
      and b.created_at >= pg_catalog.now() - interval '6 hours'
      and ((b.latitude is not null and clat is not null and public.agent_haversine_km(clat, clng, b.latitude, b.longitude) <= 2)
        or (public.niriksha_place_key(b.locality) = k and lower(b.district) = lower(r.district)))
    union all
    select pg_catalog.jsonb_build_object('kind', 'team_blocked', 'unitId', f.unit_id, 'at', f.created_at,
      'reportId', f.incident_id)
    from public.ops_field_reports f join public.sanket_reports fr on fr.id = f.incident_id
    where f.status = 'blocked' and f.simulation_run_id is not distinct from r.simulation_run_id
      and f.created_at >= pg_catalog.now() - interval '6 hours'
      and ((fr.latitude is not null and clat is not null and public.agent_haversine_km(clat, clng, fr.latitude, fr.longitude) <= 2)
        or (public.niriksha_place_key(fr.locality) = k and lower(fr.district) = lower(r.district)))
  ) signals;

  -- Silence alone is not evidence.
  if risk is null and pg_catalog.jsonb_array_length(access) = 0 then
    return null;
  end if;

  return pg_catalog.jsonb_build_object(
    'placeKey', k, 'locality', r.locality, 'district', r.district, 'latestReportId', latest,
    'reportIds', pg_catalog.to_jsonb(ids), 'reportCount', n, 'firstReportAt', first_at, 'lastReportAt', last_at,
    'quietMinutes', floor(extract(epoch from (pg_catalog.now() - last_at)) / 60)::integer,
    'lastKnownTrapped', trapped, 'incidentIds', pg_catalog.to_jsonb(incidents), 'incidentId', incidents[1],
    'centre', case when clat is null then null else pg_catalog.jsonb_build_object('latitude', clat, 'longitude', clng) end,
    'risk', risk, 'access', access, 'simulationRunId', r.simulation_run_id,
    'unknown', pg_catalog.jsonb_build_array('whether people left the area or are cut off',
      'whether phones or the mobile network are down there'),
    'clearsWhen', pg_catalog.jsonb_build_array('a new report from the area', 'an answer to a check-in',
      'a person reviews it and closes the flag'));
end;
$$;

-- Each worker tick: one event per newly quiet area (one per silence episode, keyed by its latest
-- report). The agents do the rest; this function only looks.
create function public.niriksha_scan_quiet_areas(p_quiet_minutes integer default null) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  minutes integer := coalesce(p_quiet_minutes, (select (guards ->> 'quiet_minutes')::integer
    from public.execution_policies where action_type = 'niriksha.flag_quiet_area'), 60);
  place record;
  ev jsonb;
  checked integer := 0;
  detected integer := 0;
begin
  for place in
    select distinct on (public.niriksha_place_key(s.locality), lower(pg_catalog.btrim(s.district)), s.simulation_run_id)
      s.id, s.simulation_run_id
    from public.sanket_reports s
    where s.origin_kind = 'user_submission' and s.created_at >= pg_catalog.now() - interval '6 hours'
    order by public.niriksha_place_key(s.locality), lower(pg_catalog.btrim(s.district)), s.simulation_run_id,
      s.created_at desc, s.id desc
  loop
    checked := checked + 1;
    continue when exists (select 1 from public.niriksha_quiet_areas q where q.latest_report_id = place.id);
    ev := public.niriksha_quiet_area_evidence(place.id, minutes);
    continue when ev is null;
    if public.agent_emit_event('area.quiet_detected', 'quiet_area', place.id,
         pg_catalog.jsonb_build_object('reportId', place.id, 'locality', ev ->> 'locality', 'district', ev ->> 'district',
           'quietMinutes', minutes),
         coalesce(ev ->> 'incidentId', place.id), place.simulation_run_id, 'area.quiet_detected:' || place.id) is not null then
      detected := detected + 1;
    end if;
  end loop;
  return pg_catalog.jsonb_build_object('ok', true, 'checked', checked, 'detected', detected, 'quietMinutes', minutes);
end;
$$;

-- For the agents: the flag with its evidence.
create function public.agent_quiet_area_context(p_area_id bigint) returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('id', q.id, 'placeKey', q.place_key, 'locality', q.locality, 'district', q.district,
    'latestReportId', q.latest_report_id, 'simulationRunId', q.simulation_run_id, 'status', q.status,
    'significance', q.significance, 'evidence', q.evidence, 'flaggedAt', q.flagged_at)
  from public.niriksha_quiet_areas q where q.id = p_area_id
$$;

-- A new citizen report from a flagged area: the area is no longer silent.
create function public.niriksha_quiet_area_heard_from() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.origin_kind = 'user_submission' then
    update public.niriksha_quiet_areas
    set status = 'heard_from', status_reason = 'New report ' || new.id, status_at = pg_catalog.now()
    where status = 'open' and place_key = public.niriksha_place_key(new.locality)
      and lower(district) = lower(pg_catalog.btrim(new.district))
      and simulation_run_id is not distinct from new.simulation_run_id;
  end if;
  return new;
end;
$$;
create trigger niriksha_quiet_area_heard_from after insert on public.sanket_reports
  for each row execute function public.niriksha_quiet_area_heard_from();

-- A person closes a flag, with a reason (audited).
create function public.niriksha_close_quiet_area(p_area_id bigint, p_reason text) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  q public.niriksha_quiet_areas%rowtype;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  if p_reason is null or length(pg_catalog.btrim(p_reason)) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'reason_required', 'message', 'Say why the flag can be closed.');
  end if;
  update public.niriksha_quiet_areas set status = 'closed', status_reason = pg_catalog.btrim(p_reason),
    status_at = pg_catalog.now(), closed_by = auth.uid()
  where id = p_area_id and status <> 'closed'
  returning * into q;
  if q.id is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'This flag was not found or is already closed.');
  end if;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'Duty officer', 'niriksha_quiet_area_closed', 'niriksha_quiet_area', q.id::text,
    pg_catalog.jsonb_build_object('reason', q.status_reason, 'latest_report_id', q.latest_report_id));
  return pg_catalog.jsonb_build_object('ok', true, 'id', q.id);
end;
$$;

-- Check-in answers for a flag, for staff. No names or contact details.
create function public.niriksha_quiet_area_checkins(p_area_id bigint) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('reportId', q.report_id, 'answer', q.answer,
      'askedAt', q.asked_at, 'answeredAt', q.answered_at) order by q.report_id)
    from public.niriksha_clarifications q where q.quiet_area_id = p_area_id), '[]'::jsonb);
end;
$$;

-- The citizen's own questions: contradictions and check-ins. Open until a person decides or closes.
create or replace function public.companion_my_clarifications() returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not public.has_active_role('victim') then
    raise exception 'An active citizen account is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', q.id, 'kind', case when q.quiet_area_id is null then 'contradiction' else 'checkin' end,
      'reportId', q.report_id, 'question', q.question, 'answer', q.answer,
      'askedAt', q.asked_at, 'answeredAt', q.answered_at,
      'open', case when q.candidate_id is not null then c.decision = 'pending' else a.status <> 'closed' end)
      order by q.asked_at desc, q.id desc)
    from public.niriksha_clarifications q
    left join public.niriksha_match_candidates c on c.id = q.candidate_id
    left join public.niriksha_quiet_areas a on a.id = q.quiet_area_id
    where q.user_id = auth.uid()), '[]'::jsonb);
end;
$$;

-- The citizen answers their own question. A check-in answer also marks the area "heard from";
-- it never sends, recalls or cancels anything.
create or replace function public.companion_answer_clarification(p_id bigint, p_answer text) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  q public.niriksha_clarifications%rowtype;
  still_open boolean;
begin
  if auth.uid() is null or not public.has_active_role('victim') then
    raise exception 'An active citizen account is required' using errcode = '42501';
  end if;
  if p_answer is null or p_answer not in ('yes', 'no', 'unsure') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_answer', 'message', 'Answer yes, no or not sure.');
  end if;
  select * into q from public.niriksha_clarifications where id = p_id and user_id = auth.uid() for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'This question was not found.');
  end if;
  if q.candidate_id is not null then
    select c.decision = 'pending' into still_open from public.niriksha_match_candidates c where c.id = q.candidate_id;
  else
    select a.status <> 'closed' into still_open from public.niriksha_quiet_areas a where a.id = q.quiet_area_id;
  end if;
  if not coalesce(still_open, false) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'closed', 'message', 'A person has already decided. Thank you.');
  end if;
  update public.niriksha_clarifications set answer = p_answer, answered_at = pg_catalog.now() where id = q.id;
  if q.quiet_area_id is not null then
    update public.niriksha_quiet_areas
    set status = 'heard_from', status_at = pg_catalog.now(),
        status_reason = 'Check-in answer for ' || q.report_id || ': ' ||
          case p_answer when 'yes' then 'safe' when 'no' then 'needs help' else 'not sure' end
    where id = q.quiet_area_id and status = 'open';
  end if;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'Reporter',
    case when q.quiet_area_id is null then 'niriksha_clarification_answered' else 'niriksha_checkin_answered' end,
    case when q.quiet_area_id is null then 'niriksha_match_candidate' else 'niriksha_quiet_area' end,
    coalesce(q.candidate_id, q.quiet_area_id)::text,
    pg_catalog.jsonb_build_object('report_id', q.report_id, 'answer', p_answer, 'previous', q.answer));
  return pg_catalog.jsonb_build_object('ok', true, 'id', q.id, 'answer', p_answer);
end;
$$;

insert into public.execution_policies (action_type, agent, description, mode_real, mode_simulated, guards, approver_role, consequential) values
  ('niriksha.flag_quiet_area', 'NIRIKSHA',
    'Record that an area went quiet while conditions or access worsened. Information for a person; nothing is sent or dispatched.',
    'automatic', 'automatic', '{"quiet_minutes": 60}', 'helper', false),
  ('tatpar.assess_quiet_area', 'TATPAR',
    'Rate how significant the information gap in a quiet area is. Never treated as a confirmed emergency.',
    'automatic', 'automatic', '{}', 'helper', false),
  ('raksha.suggest_area_check', 'RAKSHA',
    'Suggest a team suited to checking a quiet area. Review only; nothing is dispatched.',
    'escalation', 'escalation', '{}', 'helper', false),
  ('sandesh.area_checkin', 'SANDESH',
    'Ask the earlier reporters of a quiet area, in the app, whether they are safe. Sent only after a person approves.',
    'supervised', 'supervised', '{}', 'helper', false);

insert into public.agent_routes (event_type, agent) values
  ('area.quiet_detected', 'NIRIKSHA'),
  ('area.quiet', 'TATPAR'),
  ('area.assessed', 'RAKSHA'),
  ('area.assessed', 'SANDESH');

create or replace function public.agent_check_guards(
  p_action_type text,
  p_target_id text,
  p_args jsonb,
  p_guards jsonb
)
returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  checks jsonb := '[]'::jsonb;
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  obs_row public.niriksha_observations%rowtype;
  risk_row public.niriksha_risk_assessments%rowtype;
  analysis_row public.medha_incident_analysis%rowtype;
  inc_row public.niriksha_incidents%rowtype;
  membership public.niriksha_incident_reports%rowtype;
  distance double precision;
  body text := pg_catalog.btrim(coalesce(p_args ->> 'body', ''));
  levels text[] := array['low', 'moderate', 'high', 'severe'];
begin
  if p_action_type = 'niriksha.record_risk' then
    select * into obs_row from public.niriksha_observations where id::text = p_target_id;
    checks := checks || public.agent_guard('observation_exists', found);
    checks := checks || public.agent_guard('level_valid', (p_args ->> 'level') = any(levels));
    checks := checks || public.agent_guard('score_valid',
      (p_args ->> 'score') ~ '^[0-9]{1,3}$' and (p_args ->> 'score')::integer between 0 and 100);
    checks := checks || public.agent_guard('observation_fresh',
      obs_row.observed_at >= pg_catalog.now() - pg_catalog.make_interval(
        mins => coalesce((p_guards ->> 'max_observation_age_minutes')::integer, 180)),
      pg_catalog.jsonb_build_object('observedAt', obs_row.observed_at));

  elsif p_action_type = 'niriksha.consolidate_report' then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('report_exists', found);
    checks := checks || public.agent_guard('decision_valid', (p_args ->> 'decision') in ('new', 'link', 'review'),
      pg_catalog.jsonb_build_object('decision', p_args ->> 'decision'));
    if p_args ->> 'decision' = 'link' then
      checks := checks || public.agent_guard('target_incident_open',
        public.niriksha_incident_accepts_reports(p_args ->> 'incidentId'),
        pg_catalog.jsonb_build_object('incidentId', p_args ->> 'incidentId'));
    end if;

  elsif p_action_type = 'niriksha.replace_primary' then
    select * into inc_row from public.niriksha_incidents where id = p_target_id;
    checks := checks || public.agent_guard('incident_exists', found);
    checks := checks || public.agent_guard('incident_open', inc_row.status = 'open',
      pg_catalog.jsonb_build_object('status', inc_row.status));
    if coalesce((p_args ->> 'close')::boolean, false) then
      checks := checks || public.agent_guard('no_linked_replacement', not exists (
        select 1 from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = p_target_id and m.ended_at is null and m.role = 'linked'
          and r.verification_status <> 'disputed' and r.status not in ('resolved', 'closed')));
    else
      checks := checks || public.agent_guard('replacement_is_linked_member', exists (
        select 1 from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = p_target_id and m.ended_at is null and m.role = 'linked'
          and m.report_id = p_args ->> 'newReportId' and r.verification_status <> 'disputed'),
        pg_catalog.jsonb_build_object('newReportId', p_args ->> 'newReportId'));
    end if;

  elsif p_action_type in ('tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit', 'raksha.reinforce') then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('incident_exists', found);

  elsif p_action_type in ('tatpar.assess_incident', 'tatpar.verify_incident', 'raksha.dispatch_unit', 'sandesh.citizen_update') then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('incident_exists', found);
    checks := checks || public.agent_guard('incident_open', report_row.status not in ('resolved', 'closed') or p_action_type = 'sandesh.citizen_update',
      pg_catalog.jsonb_build_object('status', report_row.status));
    select * into membership from public.niriksha_incident_reports where report_id = p_target_id and ended_at is null;

    if p_action_type = 'tatpar.verify_incident' then
      select * into analysis_row from public.medha_incident_analysis where report_id = p_target_id;
      checks := checks || public.agent_guard('incident_primary', membership.role = 'primary',
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id, 'role', membership.role));
      checks := checks || public.agent_guard('not_yet_verified', report_row.verification_status = 'unverified',
        pg_catalog.jsonb_build_object('verificationStatus', report_row.verification_status));
      checks := checks || public.agent_guard('assessment_exists', analysis_row.report_id is not null);
      checks := checks || public.agent_guard('assessment_confident',
        case when analysis_row.report_id is null then null
          else analysis_row.confidence >= coalesce((p_guards ->> 'min_confidence')::numeric, 0.6) end,
        pg_catalog.jsonb_build_object('confidence', analysis_row.confidence,
          'minimum', coalesce((p_guards ->> 'min_confidence')::numeric, 0.6)));
    elsif p_action_type = 'raksha.dispatch_unit' then
      checks := checks || public.agent_guard('incident_verified', report_row.verification_status = 'verified');
      checks := checks || public.agent_guard('incident_primary', membership.role = 'primary',
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id, 'role', membership.role));
      checks := checks || public.agent_guard('no_active_order', not exists (
        select 1 from public.sena_dispatch_orders
        where incident_id = p_target_id and status not in ('resolved', 'reassigned', 'cancelled')));
      checks := checks || public.agent_guard('incident_no_active_order',
        membership.incident_id is null or not exists (
          select 1 from public.niriksha_incident_active_order(membership.incident_id)),
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id));
      if coalesce(p_args ->> 'unitId', '') = '' then
        checks := checks || public.agent_guard('suitable_unit_found', false,
          pg_catalog.jsonb_build_object('reason', coalesce(p_args ->> 'noUnitReason', 'No unit proposed')));
      else
        select * into unit_row from public.sena_response_units where id = p_args ->> 'unitId';
        checks := checks || public.agent_guard('unit_exists', found);
        checks := checks || public.agent_guard('unit_available',
          unit_row.status = 'available' and unit_row.assigned_incident_id is null,
          pg_catalog.jsonb_build_object('unitStatus', unit_row.status));
        checks := checks || public.agent_guard('same_simulation_scope',
          unit_row.id is not null and unit_row.simulation_run_id is not distinct from report_row.simulation_run_id);
        if report_row.latitude is null or (unit_row.current_location ->> 'latitude') is null then
          distance := null;
        else
          distance := public.agent_haversine_km(report_row.latitude, report_row.longitude,
            (unit_row.current_location ->> 'latitude')::double precision,
            (unit_row.current_location ->> 'longitude')::double precision);
        end if;
        checks := checks || public.agent_guard('within_range',
          case when distance is null then null
            else distance <= coalesce((p_guards ->> 'max_distance_km')::numeric, 80) end,
          pg_catalog.jsonb_build_object('distanceKm', round(distance::numeric, 1),
            'maximumKm', coalesce((p_guards ->> 'max_distance_km')::numeric, 80)));
        checks := checks || public.agent_guard('capability_match',
          case when pg_catalog.jsonb_typeof(p_args -> 'requiredCapabilities') <> 'array'
                 or pg_catalog.jsonb_array_length(p_args -> 'requiredCapabilities') = 0 then true
            else exists (
              select 1 from pg_catalog.jsonb_array_elements_text(p_args -> 'requiredCapabilities') as req(cap)
              where req.cap = any(unit_row.capabilities)) end,
          pg_catalog.jsonb_build_object('required', p_args -> 'requiredCapabilities', 'unit', unit_row.capabilities));
      end if;
    elsif p_action_type = 'sandesh.citizen_update' then
      checks := checks || public.agent_guard('body_length',
        length(body) between 1 and coalesce((p_guards ->> 'max_length')::integer, 600));
      checks := checks || public.agent_guard('mentions_incident', pg_catalog.strpos(body, p_target_id) > 0);
      if p_args ? 'incidentId' then
        checks := checks || public.agent_guard('recipient_in_incident',
          membership.incident_id is not distinct from (p_args ->> 'incidentId'),
          pg_catalog.jsonb_build_object('incidentId', p_args ->> 'incidentId', 'activeIncidentId', membership.incident_id));
      end if;
    end if;

  elsif p_action_type = 'raksha.reassign_unit' then
    -- The order must still be the one the recommendation was made for, and the new unit free and in scope.
    checks := checks || public.agent_guard('order_unchanged', exists (
      select 1 from public.sena_dispatch_orders o where o.id = p_args ->> 'expectedOrderId' and o.incident_id = p_target_id
        and o.status not in ('resolved', 'reassigned', 'cancelled')),
      pg_catalog.jsonb_build_object('expectedOrderId', p_args ->> 'expectedOrderId'));
    checks := checks || public.agent_guard('unit_available', exists (
      select 1 from public.sena_response_units u where u.id = p_args ->> 'newUnitId' and u.status = 'available' and u.assigned_incident_id is null),
      pg_catalog.jsonb_build_object('unitId', p_args ->> 'newUnitId'));
    checks := checks || public.agent_guard('same_dataset', public.ops_unit_scope_error(p_target_id, p_args ->> 'newUnitId') is null);
  elsif p_action_type = 'sandesh.public_alert' then
    select * into risk_row from public.niriksha_risk_assessments where id::text = p_target_id;
    checks := checks || public.agent_guard('risk_exists', found);
    checks := checks || public.agent_guard('risk_level_meets_threshold',
      array_position(levels, risk_row.level) >= array_position(levels, coalesce(p_guards ->> 'min_level', 'high')),
      pg_catalog.jsonb_build_object('level', risk_row.level));
    checks := checks || public.agent_guard('body_length',
      length(body) between 1 and coalesce((p_guards ->> 'max_length')::integer, 600));
    checks := checks || public.agent_guard('mentions_district',
      risk_row.district is not null and pg_catalog.strpos(lower(body), lower(risk_row.district)) > 0);
  end if;

  -- Rain advisory (review only, never published): needs a recorded model-estimate indicator.
  if p_action_type = 'sandesh.rain_advisory' then
    select * into risk_row from public.niriksha_risk_assessments where id::text = p_target_id;
    checks := checks || public.agent_guard('risk_exists', found);
    checks := checks || public.agent_guard('from_model_estimate',
      exists (select 1 from public.niriksha_observations o where o.id = risk_row.observation_id and o.kind = 'model_estimate'));
    checks := checks || public.agent_guard('body_length', length(body) between 1 and 600);
    checks := checks || public.agent_guard('states_estimate', pg_catalog.strpos(lower(body), 'estimate') > 0);
    checks := checks || public.agent_guard('mentions_district',
      risk_row.district is not null and pg_catalog.strpos(lower(body), lower(risk_row.district)) > 0);
  end if;

  -- Quiet areas: information for a person. The flag needs the evidence to still hold; the follow-ups
  -- need the flag to exist and not be closed.
  if p_action_type = 'niriksha.flag_quiet_area' then
    checks := checks || public.agent_guard('area_still_quiet',
      public.niriksha_quiet_area_evidence(p_target_id, coalesce((p_guards ->> 'quiet_minutes')::integer, 60)) is not null);
    checks := checks || public.agent_guard('not_already_flagged',
      not exists (select 1 from public.niriksha_quiet_areas q where q.latest_report_id = p_target_id));
  elsif p_action_type in ('tatpar.assess_quiet_area', 'raksha.suggest_area_check', 'sandesh.area_checkin') then
    checks := checks || public.agent_guard('quiet_area_open', exists (
      select 1 from public.niriksha_quiet_areas q
      where q.id::text = p_args ->> 'quietAreaId' and q.latest_report_id = p_target_id and q.status <> 'closed'),
      pg_catalog.jsonb_build_object('quietAreaId', p_args ->> 'quietAreaId'));
    if p_action_type = 'tatpar.assess_quiet_area' then
      checks := checks || public.agent_guard('significance_valid',
        (p_args ->> 'significance') in ('high', 'moderate', 'low'));
    end if;
    if p_action_type = 'sandesh.area_checkin' then
      checks := checks || public.agent_guard('body_length', length(body) between 1 and 600);
    end if;
  end if;

  if p_action_type like 'sandesh.%' then
    checks := checks || public.agent_guard('facts_referenced',
      pg_catalog.jsonb_typeof(p_args -> 'factRefs') = 'array' and pg_catalog.jsonb_array_length(p_args -> 'factRefs') > 0
      and not exists (
        select 1 from pg_catalog.jsonb_array_elements_text(p_args -> 'factRefs') as f(ref)
        where f.ref !~ '^[0-9]{1,18}$' or not exists (select 1 from public.agent_events e where e.id = f.ref::bigint)));
  end if;
  return checks;
end;
$$;

create or replace function public.agent_run_action(
  p_action_id uuid,
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, pg_temp
as $$
declare
  action_row public.agent_actions%rowtype;
  run_out jsonb;
  new_id uuid;
  ev jsonb;
  area_id bigint;
  area_row public.niriksha_quiet_areas%rowtype;
  recipient record;
  asked integer;
begin
  select * into action_row from public.agent_actions where id = p_action_id for update;
  perform pg_catalog.set_config('abhedya.causation_action', p_action_id::text, true);
  begin
    case action_row.action_type
      when 'niriksha.record_risk' then
        insert into public.niriksha_risk_assessments
          (observation_id, district, level, score, reasons, algorithm_version, simulation_run_id, action_id)
        select obs.id, obs.district, action_row.args ->> 'level', (action_row.args ->> 'score')::integer,
          coalesce(action_row.args -> 'reasons', '[]'::jsonb),
          coalesce(action_row.args ->> 'algorithmVersion', 'niriksha-thresholds-1'),
          obs.simulation_run_id, action_row.id
        from public.niriksha_observations obs where obs.id::text = action_row.target_id
        returning id into new_id;
        run_out := pg_catalog.jsonb_build_object('ok', true, 'riskId', new_id);
      when 'niriksha.consolidate_report' then
        run_out := public.niriksha_consolidate_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
          action_row.args ->> 'decision', action_row.args ->> 'incidentId');
      when 'niriksha.replace_primary' then
        if coalesce((action_row.args ->> 'close')::boolean, false) then
          run_out := public.niriksha_close_incident_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
            coalesce(action_row.decision_reason, action_row.args ->> 'reason'));
        else
          run_out := public.niriksha_replace_primary_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
            action_row.args ->> 'newReportId',
            coalesce(action_row.decision_reason, '') || ' (' || coalesce(action_row.args ->> 'reason', 'primary review') || ')');
        end if;
      when 'niriksha.flag_quiet_area' then
        -- The evidence is computed again at run time: a report that arrived since is respected.
        ev := public.niriksha_quiet_area_evidence(action_row.target_id, coalesce((action_row.args ->> 'quietMinutes')::integer, 60));
        if ev is null then
          run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'no_longer_quiet',
            'message', 'The area is no longer quiet, or the evidence no longer holds.');
        else
          insert into public.niriksha_quiet_areas
            (place_key, locality, district, latest_report_id, simulation_run_id, evidence, flag_action_id)
          values (ev ->> 'placeKey', ev ->> 'locality', ev ->> 'district', action_row.target_id,
            action_row.simulation_run_id, ev, action_row.id)
          returning id into area_id;
          perform public.agent_emit_event('area.quiet', 'quiet_area', area_id::text,
            pg_catalog.jsonb_build_object('quietAreaId', area_id, 'reportId', action_row.target_id),
            coalesce(ev ->> 'incidentId', action_row.target_id), action_row.simulation_run_id, 'area.quiet:' || area_id);
          run_out := pg_catalog.jsonb_build_object('ok', true, 'quietAreaId', area_id);
        end if;
      when 'tatpar.assess_quiet_area' then
        update public.niriksha_quiet_areas
        set significance = action_row.args ->> 'significance',
            significance_reasons = coalesce(action_row.args -> 'reasons', '[]'::jsonb),
            assessed_at = pg_catalog.now()
        where id = (action_row.args ->> 'quietAreaId')::bigint and status <> 'closed'
        returning * into area_row;
        if area_row.id is null then
          run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'quiet_area_closed');
        else
          perform public.agent_emit_event('area.assessed', 'quiet_area', area_row.id::text,
            pg_catalog.jsonb_build_object('quietAreaId', area_row.id, 'reportId', area_row.latest_report_id,
              'significance', area_row.significance),
            coalesce(area_row.evidence ->> 'incidentId', area_row.latest_report_id), area_row.simulation_run_id,
            'area.assessed:' || area_row.id);
          run_out := pg_catalog.jsonb_build_object('ok', true, 'significance', area_row.significance);
        end if;
      when 'sandesh.area_checkin' then
        -- One in-app question per earlier reporter of the area (their latest report there).
        -- Simulated and staff-entered reports are never asked. Nothing is sent by SMS or email.
        select * into area_row from public.niriksha_quiet_areas where id = (action_row.args ->> 'quietAreaId')::bigint;
        asked := 0;
        for recipient in
          select distinct on (s.owner_id) s.id, s.owner_id
          from public.sanket_reports s
          where s.id in (select pg_catalog.jsonb_array_elements_text(area_row.evidence -> 'reportIds'))
            and s.owner_id is not null and s.simulation_run_id is null and s.origin_kind = 'user_submission'
          order by s.owner_id, s.created_at desc, s.id desc
        loop
          insert into public.niriksha_clarifications (quiet_area_id, report_id, user_id, question)
          values (area_row.id, recipient.id, recipient.owner_id, public.niriksha_checkin_question())
          on conflict do nothing;
          if found then
            asked := asked + 1;
            perform public.citizen_notify(recipient.id, 'clarification', 'Are you safe?',
              pg_catalog.btrim(action_row.args ->> 'body'), 'checkin:' || area_row.id || ':' || recipient.id);
          end if;
        end loop;
        run_out := pg_catalog.jsonb_build_object('ok', true, 'asked', asked);
      when 'tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit', 'raksha.reinforce', 'sandesh.rain_advisory', 'raksha.suggest_area_check' then
        -- A review is recorded by the decision itself; any change is made through the helper RPCs.
        run_out := pg_catalog.jsonb_build_object('ok', true, 'acknowledged', true);
      when 'tatpar.assess_incident' then
        run_out := pg_catalog.jsonb_build_object('ok', true, 'assessment', public.medha_assess_core(action_row.target_id));
      when 'tatpar.verify_incident' then
        perform public.medha_review_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id, 'verified',
          coalesce(nullif(action_row.args ->> 'note', ''), 'Verified by ' || p_actor_label));
        run_out := pg_catalog.jsonb_build_object('ok', true);
      when 'raksha.reassign_unit' then
        -- Runs the human reassignment RPC inside the approving person's session (it checks their
        -- role, locks the order and both units, and records the reason).
        run_out := public.sena_reassign_unit(action_row.target_id, action_row.args ->> 'expectedOrderId',
          action_row.args ->> 'newUnitId',
          'Approved RAKSHA recommendation: ' || coalesce(action_row.args ->> 'reason', 'replacement unit'),
          action_row.args ->> 'missionBrief');
      when 'raksha.dispatch_unit' then
        run_out := public.sena_commit_assignment_core(p_actor, p_actor_kind, p_actor_label,
          action_row.target_id, action_row.args ->> 'unitId', action_row.args ->> 'priority',
          action_row.args ->> 'missionBrief');
      when 'sandesh.citizen_update', 'sandesh.public_alert' then
        insert into public.sandesh_messages
          (audience, report_id, district, language, body, fact_refs, composed_by, simulation_run_id, action_id,
           incident_id, source_event_id, logical_key)
        values (
          case when action_row.action_type = 'sandesh.citizen_update' then 'citizen' else 'public' end,
          case when action_row.action_type = 'sandesh.citizen_update' then action_row.target_id end,
          case when action_row.action_type = 'sandesh.public_alert' then
            (select district from public.niriksha_risk_assessments where id::text = action_row.target_id) end,
          coalesce(action_row.args ->> 'language', 'en'),
          pg_catalog.btrim(action_row.args ->> 'body'),
          action_row.args -> 'factRefs',
          coalesce(action_row.args ->> 'composedBy', 'template'),
          action_row.simulation_run_id, action_row.id,
          action_row.args ->> 'incidentId',
          (action_row.args -> 'factRefs' ->> 0)::bigint,
          action_row.idempotency_key)
        returning id into new_id;
        run_out := pg_catalog.jsonb_build_object('ok', true, 'messageId', new_id);
      else
        run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'unknown_action_type');
    end case;
  exception when others then
    run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'execution_error', 'message', sqlerrm);
  end;
  perform pg_catalog.set_config('abhedya.causation_action', '', true);

  update public.agent_actions
  set status = case when (run_out ->> 'ok')::boolean then 'executed' else 'failed' end,
      result = case when (run_out ->> 'ok')::boolean then run_out end,
      error = case when (run_out ->> 'ok')::boolean then null else run_out end,
      executed_by_kind = p_actor_kind,
      updated_at = pg_catalog.now()
  where id = p_action_id;

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, p_actor_kind, p_actor_label,
    'agent_action_' || case when (run_out ->> 'ok')::boolean then 'executed' else 'failed' end,
    'agent_action', p_action_id::text,
    pg_catalog.jsonb_build_object('action_type', action_row.action_type, 'target_id', action_row.target_id,
      'simulated', action_row.simulated, 'result', run_out));
  return run_out;
end;
$$;

alter function public.niriksha_checkin_question() owner to postgres;
alter function public.niriksha_quiet_area_evidence(text, integer) owner to postgres;
alter function public.niriksha_scan_quiet_areas(integer) owner to postgres;
alter function public.agent_quiet_area_context(bigint) owner to postgres;
alter function public.niriksha_quiet_area_heard_from() owner to postgres;
alter function public.niriksha_close_quiet_area(bigint, text) owner to postgres;
alter function public.niriksha_quiet_area_checkins(bigint) owner to postgres;
revoke all on function public.niriksha_checkin_question() from public, anon, authenticated;
revoke all on function public.niriksha_quiet_area_evidence(text, integer) from public, anon, authenticated;
revoke all on function public.niriksha_scan_quiet_areas(integer) from public, anon, authenticated;
revoke all on function public.agent_quiet_area_context(bigint) from public, anon, authenticated;
revoke all on function public.niriksha_quiet_area_heard_from() from public, anon, authenticated;
revoke all on function public.niriksha_close_quiet_area(bigint, text) from public, anon;
revoke all on function public.niriksha_quiet_area_checkins(bigint) from public, anon;
grant execute on function public.niriksha_quiet_area_evidence(text, integer) to service_role;
grant execute on function public.niriksha_scan_quiet_areas(integer) to service_role;
grant execute on function public.agent_quiet_area_context(bigint) to service_role;
grant execute on function public.niriksha_close_quiet_area(bigint, text) to authenticated;
grant execute on function public.niriksha_quiet_area_checkins(bigint) to authenticated;

commit;

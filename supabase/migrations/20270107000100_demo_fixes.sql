-- Fixes for three weaknesses seen in the live demo of 2026-12-21 (SNK-0063 to SNK-0070).
--
-- 1. RAKSHA offered one team to several incidents: a team in another waiting proposal still counted
--    as free. It is now skipped, unless this incident is more urgent than the one it is proposed for.
--    An approval refused because its team was taken now makes RAKSHA look again.
-- 2. TATPAR scored "three people are stuck inside a house" as low, because it read trapped,
--    injured and vulnerable people only from the form's number fields. Fixed, quoted phrases in the
--    report text now count when no number was entered (medha-rules-v4).
-- 3. NIRIKSHA treated "Brahmavar" and "Brahamavara" as different places. Spelling variants now
--    compare as equal. Without shared coordinates that can still only ask for a person's review.
--
-- Functions only: no table, policy or existing row changes. Copied functions are verbatim except
-- for the lines described above. Approval rules and the final safety check are unchanged.
begin;

-- ---------------------------------------------------------------------------
-- 1. RAKSHA: teams already offered elsewhere
-- ---------------------------------------------------------------------------

-- Teams named in another incident's waiting proposal, in the same dataset only: a leftover test or
-- simulated proposal must never keep a real team from a live incident. blocks = false when this incident is more
-- urgent, so an urgent case is never kept from a team by a lesser one that nobody has decided.
create function public.agent_unit_holds(p_report_id text)
returns table (unit_id text, held_for text, blocks boolean)
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  with own as (
    select public.niriksha_priority_rank(coalesce(i.priority_snapshot, a.suggested_priority, r.urgency::text)) as rank,
           r.simulation_run_id as run_id, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary) as dataset
    from public.sanket_reports r
    left join public.niriksha_incident_reports m on m.report_id = r.id and m.ended_at is null
    left join public.niriksha_incidents i on i.id = m.incident_id
    left join public.medha_incident_analysis a on a.report_id = r.id
    where r.id = p_report_id
  ), waiting as (
    select case act.action_type when 'raksha.reassign_unit' then act.args ->> 'newUnitId' else act.args ->> 'unitId' end as unit_id,
           act.target_id as held_for,
           -- A replacement for a team that is blocked in the field is never taken away.
           case act.action_type when 'raksha.reassign_unit' then 4
             else public.niriksha_priority_rank(act.args ->> 'priority') end as rank,
           act.created_at
    from public.agent_actions act
    join public.sanket_reports t on t.id = act.target_id
    join own on own.run_id is not distinct from t.simulation_run_id
            and own.dataset = public.ops_dataset_of(t.simulation_run_id, t.id, t.summary)
    where act.status in ('awaiting_approval', 'escalated')
      and act.action_type in ('raksha.dispatch_unit', 'raksha.reassign_unit')
      and act.target_id <> p_report_id
      and t.status not in ('resolved', 'closed')
      and (act.action_type = 'raksha.reassign_unit' or public.ops_order_for_report(act.target_id) is null)
  )
  select distinct on (w.unit_id) w.unit_id, w.held_for, w.rank >= coalesce((select rank from own), 0)
  from waiting w
  where w.unit_id is not null
  order by w.unit_id, w.rank desc, w.created_at
$$;
alter function public.agent_unit_holds(text) owner to postgres;
revoke all on function public.agent_unit_holds(text) from public, anon, authenticated;

create or replace function public.agent_candidate_units(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', u.id, 'name', u.name, 'agency', u.agency, 'capabilities', pg_catalog.to_jsonb(u.capabilities),
      'personnelCount', u.personnel_count, 'contestedBy', h.held_for,
      'distanceKm', case when r.latitude is null or (u.current_location ->> 'latitude') is null then null
        else round(public.agent_haversine_km(r.latitude, r.longitude,
          (u.current_location ->> 'latitude')::double precision,
          (u.current_location ->> 'longitude')::double precision)::numeric, 2) end)
    order by u.id), '[]'::jsonb)
  from public.sanket_reports r
  join public.sena_response_units u
    on u.simulation_run_id is not distinct from r.simulation_run_id
   and public.ops_dataset_of(u.simulation_run_id, u.id, u.name) = public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
   and u.status = 'available' and u.assigned_incident_id is null
  left join public.agent_unit_holds(p_report_id) h on h.unit_id = u.id
  where r.id = p_report_id and not coalesce(h.blocks, false)
$$;

create or replace function public.agent_unit_options(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'assignedIncidentId', u.assigned_incident_id,
      'capabilities', pg_catalog.to_jsonb(u.capabilities), 'personnelCount', u.personnel_count,
      'proposedFor', case when h.blocks then h.held_for end,
      'distanceKm', case when r.latitude is null or (u.current_location ->> 'latitude') is null then null
        else round(public.agent_haversine_km(r.latitude, r.longitude,
          (u.current_location ->> 'latitude')::double precision,
          (u.current_location ->> 'longitude')::double precision)::numeric, 2) end)
    order by u.id), '[]'::jsonb)
  from public.sanket_reports r
  join public.sena_response_units u
    on u.simulation_run_id is not distinct from r.simulation_run_id
   and public.ops_dataset_of(u.simulation_run_id, u.id, u.name) = public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
  left join public.agent_unit_holds(p_report_id) h on h.unit_id = u.id
  where r.id = p_report_id
$$;

create or replace function public.ops_decide_action(
  p_idempotency_key text,
  p_action_id uuid,
  p_decision text,
  p_reason text,
  p_dataset_mode text,
  p_args_patch jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  request jsonb := pg_catalog.jsonb_build_object('actionId', p_action_id, 'decision', p_decision,
    'reason', pg_catalog.btrim(coalesce(p_reason, '')), 'mode', p_dataset_mode, 'argsPatch', p_args_patch);
  prior jsonb;
  action_row public.agent_actions%rowtype;
  dataset text;
  result jsonb;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'decide_action', request);
  if prior is not null then
    return prior;
  end if;

  select * into action_row from public.agent_actions where id = p_action_id;
  if found then
    dataset := public.ops_dataset_of(action_row.simulation_run_id, action_row.target_id,
      (select summary from public.sanket_reports where id = action_row.target_id));
    if not public.ops_dataset_visible(p_dataset_mode, dataset, action_row.simulation_run_id, null) then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
        'message', 'This decision belongs to ' || replace(dataset, '_', ' ') || ' data, which this screen does not act on.');
    end if;
  end if;
  if result is null then
    result := public.agent_decide_action(p_action_id, p_decision, p_reason, p_args_patch);
  end if;

  -- An approved grouping that no longer matches the picture (another report arrived meanwhile) is
  -- refused by its re-check. NIRIKSHA then re-plans the report with the current picture, so it is
  -- never left without an incident or a proposal. The event goes to NIRIKSHA only, once per action.
  if p_decision = 'approve' and action_row.action_type = 'niriksha.consolidate_report'
     and (select status from public.agent_actions where id = p_action_id) = 'failed'
     and result -> 'result' ->> 'code' = 'stale_consolidation' then
    perform public.agent_emit_event('incident.reported', 'incident', action_row.target_id,
      pg_catalog.jsonb_build_object('reportId', action_row.target_id, 'replanAfter', p_action_id, 'reason', 'stale_consolidation',
        'simulated', action_row.simulation_run_id is not null),
      action_row.target_id, action_row.simulation_run_id, 'incident.reported:replan:' || p_action_id);
    result := result || pg_catalog.jsonb_build_object('replanned', true,
      'message', 'The picture changed since this was proposed, so it was not applied. NIRIKSHA is re-checking the report.');
  end if;

  -- An approved dispatch whose team was taken meanwhile is refused by the final check. RAKSHA then
  -- looks again with the teams that are free now; the new proposal also waits for its decision.
  if p_decision = 'approve' and action_row.action_type = 'raksha.dispatch_unit'
     and (select status from public.agent_actions where id = p_action_id) = 'failed'
     and result -> 'result' ->> 'code' = 'unit_unavailable' then
    perform public.agent_emit_event('incident.verified', 'incident', action_row.target_id,
      pg_catalog.jsonb_build_object('reportId', action_row.target_id, 'replanAfter', p_action_id, 'reason', 'unit_unavailable',
        'simulated', action_row.simulation_run_id is not null),
      action_row.target_id, action_row.simulation_run_id, 'incident.verified:replan:' || p_action_id);
    result := result || pg_catalog.jsonb_build_object('replanned', true,
      'message', 'That team was assigned elsewhere in the meantime, so nothing was dispatched. RAKSHA is looking for another team.');
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'decide_action', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. TATPAR: people at risk described in words
-- ---------------------------------------------------------------------------

-- The first phrase about trapped, injured and vulnerable people, sentence by sentence, or null.
-- Fixed patterns, no model. Denials ("no one is trapped") and stuck vehicles do not count.
create function public.medha_people_in_text(p_summary text, p_details text)
returns jsonb
language plpgsql immutable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  body text := replace(lower(coalesce(p_summary, '') || '. ' || coalesce(p_details, '')), chr(8217), '''');
  people constant text := '\m(people|persons?|famil(y|ies)|residents?|neighbou?rs?|villagers?|passengers?|students?|workers?|patients?|child(ren)?|kids?|wom[ae]n|m[ae]n|lady|parents?|mother|father|grand(mother|father|parents)|elderly|someone|somebody|we|i|he|she|they)\M';
  held constant text := '\m(stuck|trapped|stranded|marooned)\M';
  vehicle constant text := '(vehicles?|cars?|bus(es)?|trucks?|lorry|lorries|bikes?|autos?|animals?|cattle|cows?|dogs?)';
  hurt constant text := '\m(injur(y|ies|ed)|bleeding|casualt(y|ies))\M';
  frail constant text := '\m(elderly|senior citizens?|old (man|woman|lady|people|person|couple)|grand(mother|father|parents|ma|pa)|pregnant|infants?|newborn|bab(y|ies)|toddlers?|child(ren)?|kids?|disabled|wheelchair|bedridden|paraly[sz]ed)\M';
  all_safe boolean := public.niriksha_all_safe_phrase(body) is not null;
  s text;
  hit text;
  trapped text;
  injured text;
  vulnerable text;
begin
  for s in select btrim(x) from pg_catalog.regexp_split_to_table(body, '[.!?;\n]+') as x loop
    if trapped is null and not all_safe
       and not (s ~ '\m(was|were|been) rescued\M' and s !~ '\mnot\M') then
      hit := coalesce(
        (pg_catalog.regexp_match(s, '((cannot|can''t|cant|can not|unable to|not able to) (get out(side)?|go out(side)?|come out(side)?|leave the (house|home|building)|escape))'))[1],
        case when s !~ ('\m(no ?one|nobody|none|no longer|not|never|no (people|persons?|residents?|family|passengers?))\M( [a-z]+){0,2} ' || held) then coalesce(
          (pg_catalog.regexp_match(s, '(' || people || '.{0,60}' || held || ')'))[1],
          (pg_catalog.regexp_match(s, '(' || held || ' (inside|(in|on) (the|a|an|our|my|their|his|her) (house|home|building|roof|rooftop|terrace|school|temple)))'))[1],
          (pg_catalog.regexp_match(s, '(' || people || '[^,]{0,25} on (the |a |our |their |my )?(roof|rooftop|terrace)\M)'))[1]) end);
      if hit is not null and not (hit ~ ('\m' || vehicle || '( (is|are|got|get|have been|has been))? ' || held)
                                  and hit !~ ('\min (a|an|the|our|my|their|his|her) ' || vehicle)) then
        trapped := left(hit, 90);
      end if;
    end if;
    if injured is null then
      hit := coalesce((pg_catalog.regexp_match(s, '(unconscious|not breathing|chest pain|heart attack)'))[1],
        case when s !~ ('\m(no|not|without|nobody|no ?one|none)\M( [a-z]+){0,3} ' || hurt) then (pg_catalog.regexp_match(s, '(' || hurt || ')'))[1] end);
      injured := hit;
    end if;
    if vulnerable is null and s !~ ('\mno ' || frail) then
      vulnerable := (pg_catalog.regexp_match(s, '(' || frail || ')'))[1];
    end if;
  end loop;
  return pg_catalog.jsonb_build_object('trapped', trapped, 'injured', injured, 'vulnerable', vulnerable);
end;
$$;
alter function public.medha_people_in_text(text, text) owner to postgres;
revoke all on function public.medha_people_in_text(text, text) from public, anon, authenticated;

create or replace function public.medha_calculate_priority(p_report_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
  factors jsonb := '[]'::jsonb;
  unknown_factors jsonb := '[]'::jsonb;
  urgency_score integer;
  assistance_score integer := 0;
  assistance_label text;
  score integer := 0;
  confidence integer := 100;
  elapsed_hours numeric;
  assessed_at timestamptz := pg_catalog.statement_timestamp();
  priority text;
  field_row record;
  field_confidence integer := 0;
  -- medha-rules-v3: incident context and report text
  inc_id text;
  pic jsonb;
  hard_conflicts integer := 0;
  soft_conflicts integer := 0;
  pending_contradicting integer := 0;
  conflict_penalty integer := 0;
  members integer := 1;
  linked record;
  report_text text;
  phrase text;
  said jsonb;
  review_reasons jsonb := '[]'::jsonb;
begin
  select * into report_row
  from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission';
  if not found then
    raise exception 'Operational SANKET report % not found', p_report_id;
  end if;

  urgency_score := case report_row.urgency
    when 'critical' then 8
    when 'high' then 5
    when 'medium' then 3
    else 1
  end;
  factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
    'key', 'reported-urgency',
    'label', 'Reporter-selected urgency: ' || report_row.urgency::text,
    'points', urgency_score,
    'explanation', 'Self-reported urgency is included as a signal, not independently verified.'
  ));

  if report_row.report_type = 'sos' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'sos', 'label', 'SOS report', 'points', 2,
      'explanation', 'An SOS request indicates an immediate assistance request.'
    ));
  elsif report_row.report_type = 'assistance' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'assistance', 'label', 'Assistance request', 'points', 1,
      'explanation', 'A request for assistance contributes to the review score.'
    ));
  end if;

  select least(4, coalesce(sum(case need
    when 'rescue' then 2
    when 'medical' then 2
    when 'evacuation' then 2
    when 'shelter' then 1
    when 'transport' then 1
    when 'food_water' then 1
    else 0
  end), 0)), pg_catalog.string_agg(need::text, ', ')
  into assistance_score, assistance_label
  from pg_catalog.unnest(report_row.assistance_needs) as needs(need);

  if assistance_score > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'assistance-needs',
      'label', 'Critical assistance needs reported',
      'points', assistance_score,
      'explanation', 'Selected assistance needs: ' || assistance_label || '.'
    ));
  end if;

  if report_row.reported_injuries_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Reported injuries');
  elsif report_row.reported_injuries_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'injuries',
      'label', report_row.reported_injuries_count || ' reported injuries',
      'points', 4,
      'explanation', 'Injuries were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.people_trapped_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('People trapped');
  elsif report_row.people_trapped_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'trapped',
      'label', report_row.people_trapped_count || ' people reported trapped',
      'points', 5,
      'explanation', 'People trapped were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.vulnerable_people_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Vulnerable people');
  elsif report_row.vulnerable_people_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'vulnerable-people',
      'label', report_row.vulnerable_people_count || ' vulnerable people reported',
      'points', 3,
      'explanation', 'Vulnerable people were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.people_affected_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Number of people affected');
  elsif report_row.people_affected_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'people-affected',
      'label', report_row.people_affected_count || ' people affected',
      'points', least(3, ceil(report_row.people_affected_count / 10.0)::integer),
      'explanation', 'Affected-person count was explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.verification_status <> 'verified' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'verification',
      'label', 'Report is ' || report_row.verification_status::text,
      'points', 0,
      'explanation', 'Verification status reduces confidence and requires human review; it does not lower reported risk.'
    ));
  end if;

  elapsed_hours := greatest(0, pg_catalog.date_part('epoch', assessed_at - report_row.created_at) / 3600);
  if report_row.status not in ('resolved', 'closed') and elapsed_hours >= 6 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'unresolved-age',
      'label', 'Unresolved for ' || floor(elapsed_hours)::integer || ' hours',
      'points', case when elapsed_hours >= 24 then 2 else 1 end,
      'explanation', 'Time since submission is a review signal; it does not change SANKET status.'
    ));
  end if;

  -- Field evidence (medha-rules-v2): the latest status a responder reported on this report's
  -- active dispatch. Only an active order counts; a resolved or reassigned order's reports are history.
  select f.status, f.note, f.actor_label, f.created_at into field_row
  from public.ops_field_reports f
  join public.sena_dispatch_orders o on o.id = f.order_id
  where f.incident_id = report_row.id and f.status is not null
    and o.status not in ('resolved', 'reassigned', 'cancelled')
  order by f.created_at desc, f.id desc
  limit 1;
  if field_row.status = 'blocked' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'field-blocked',
      'label', 'Response team blocked: ' || left(coalesce(field_row.note, 'no note'), 160),
      'points', 3,
      'explanation', 'Reported by ' || coalesce(field_row.actor_label, 'a responder') || ' at '
        || pg_catalog.to_char(field_row.created_at at time zone 'Asia/Kolkata', 'HH24:MI') || ' IST: the team cannot reach the location, so the people reported are still waiting.',
      'source', 'field_report'
    ));
  elsif field_row.status = 'on_scene' then
    field_confidence := 10;
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'field-on-scene',
      'label', 'Responder on scene' || coalesce(': ' || left(field_row.note, 160), ''),
      'points', 0,
      'explanation', 'Reported by ' || coalesce(field_row.actor_label, 'a responder') || ' at '
        || pg_catalog.to_char(field_row.created_at at time zone 'Asia/Kolkata', 'HH24:MI') || ' IST: the situation was seen in person, which raises confidence, not the reported risk.',
      'source', 'field_report'
    ));
  end if;

  -- Incident context (medha-rules-v3): NIRIKSHA's latest picture of the report's incident.
  select m.incident_id into inc_id from public.niriksha_incident_reports m where m.report_id = report_row.id and m.ended_at is null;
  if inc_id is not null then
    select p.picture into pic from public.niriksha_incident_pictures p where p.incident_id = inc_id order by p.id desc limit 1;
    select count(*) into members from public.niriksha_incident_reports m where m.incident_id = inc_id and m.ended_at is null;
    if pic is not null then
      select count(*) filter (where c ->> 'severity' = 'hard'), count(*) filter (where c ->> 'severity' = 'soft')
      into hard_conflicts, soft_conflicts from pg_catalog.jsonb_array_elements(coalesce(pic -> 'conflicts', '[]'::jsonb)) c;
      select count(*) into pending_contradicting from pg_catalog.jsonb_array_elements(coalesce(pic -> 'pendingReviews', '[]'::jsonb)) p
      where (p ->> 'contradicts')::boolean;
    end if;
    if hard_conflicts + soft_conflicts + pending_contradicting > 0 then
      conflict_penalty := 15 * least(hard_conflicts, 2) + 5 * least(soft_conflicts, 2) + 10 * least(pending_contradicting, 1);
      factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'key', 'niriksha-conflicts',
        'label', 'Reports about this incident disagree (' || hard_conflicts || ' contradiction(s), ' || soft_conflicts || ' disagreement(s)'
          || case when pending_contradicting > 0 then ', and a contradicting report waits for review' else '' end || ')',
        'points', 0,
        'explanation', 'From NIRIKSHA''s comparison of ' || inc_id || '. Conflicting evidence lowers confidence by ' || conflict_penalty
          || ' points and asks a person to check; it does not lower the reported risk.',
        'source', 'niriksha'));
    end if;

    -- People at risk across linked reports: the highest count any report gives (never a sum),
    -- counted when this report gives none, with every report's value shown when they differ.
    if members > 1 then
      for linked in
        select 'people trapped' as what, 'linked-people-trapped' as key, 5 as pts, max(r.people_trapped_count) as top,
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.people_trapped_count::text, 'not stated'), ', ' order by r.id) as values_text,
               count(distinct r.people_trapped_count) filter (where r.people_trapped_count is not null) as distinct_values,
               report_row.people_trapped_count as own
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
        union all
        select 'injured people', 'linked-injuries', 4, max(r.reported_injuries_count),
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.reported_injuries_count::text, 'not stated'), ', ' order by r.id),
               count(distinct r.reported_injuries_count) filter (where r.reported_injuries_count is not null), report_row.reported_injuries_count
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
        union all
        select 'vulnerable people', 'linked-vulnerable', 3, max(r.vulnerable_people_count),
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.vulnerable_people_count::text, 'not stated'), ', ' order by r.id),
               count(distinct r.vulnerable_people_count) filter (where r.vulnerable_people_count is not null), report_row.vulnerable_people_count
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
      loop
        if coalesce(linked.top, 0) > 0 and coalesce(linked.own, 0) = 0 then
          factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'key', linked.key,
            'label', 'Up to ' || linked.top || ' ' || linked.what || ' reported in linked reports',
            'points', linked.pts,
            'explanation', 'Reports in ' || inc_id || ' say: ' || linked.values_text || '. The highest is used, never a sum'
              || case when linked.distinct_values > 1 then '; the reports disagree, so this needs checking' else '' end || '.',
            'source', 'linked_reports'));
        end if;
      end loop;
    end if;
  end if;

  -- Access and infrastructure stated in the report text (fixed, explained phrases).
  report_text := lower(coalesce(report_row.summary, '') || ' ' || coalesce(report_row.details, ''));
  phrase := (pg_catalog.regexp_match(report_text, '(road (is )?((completely|fully|totally) )?(blocked|cut off|washed away|under ?water|submerged)|no road access|cannot reach|can''t reach|bridge (has )?(collapsed|washed away|submerged|under water)|cut off from)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'access-cut-off',
      'label', 'Access reported cut off', 'points', 2,
      'explanation', 'The report says "' || phrase || '": responders may need boats or another route.', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '((wall|house|roof|building|ceiling) (has )?(collapsed|caved in|fallen)|landslide|mudslide|cracks? in the (wall|house|building))'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'structural-damage',
      'label', 'Structural damage or landslide reported', 'points', 3,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '(live wires?|electric(al)? (wires?|lines?) (in|under) (the )?water|electrocut[a-z]*|sparking)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'electrical-hazard',
      'label', 'Electrical hazard reported', 'points', 2,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '((neck|chest|shoulder)[- ]deep|water (is )?rising (fast|quickly|rapidly)|roof level|above the (first|ground) floor)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'dangerous-water',
      'label', 'Dangerous water level reported', 'points', 2,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;

  -- People at risk stated only in words (medha-rules-v4). A number in the form, or one from a
  -- linked report, always wins; the count itself stays unknown, so confidence is not raised.
  said := public.medha_people_in_text(report_row.summary, report_row.details);
  if report_row.people_trapped_count is null and said ->> 'trapped' is not null
     and not factors @> '[{"key": "linked-people-trapped"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'trapped-text',
      'label', 'People described as trapped', 'points', 5,
      'explanation', 'The report says "' || (said ->> 'trapped') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;
  if report_row.reported_injuries_count is null and said ->> 'injured' is not null
     and not factors @> '[{"key": "linked-injuries"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'injuries-text',
      'label', 'Injury or medical danger described', 'points', 4,
      'explanation', 'The report says "' || (said ->> 'injured') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;
  if report_row.vulnerable_people_count is null and said ->> 'vulnerable' is not null
     and not factors @> '[{"key": "linked-vulnerable"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'vulnerable-text',
      'label', 'Vulnerable people described', 'points', 3,
      'explanation', 'The report says "' || (said ->> 'vulnerable') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;

  select coalesce(sum((factor ->> 'points')::integer), 0)
  into score
  from pg_catalog.jsonb_array_elements(factors) as entries(factor);

  priority := case
    when score >= 15 then 'critical'
    when score >= 10 then 'high'
    when score >= 6 then 'medium'
    else 'low'
  end;
  confidence := least(100, greatest(
    20,
    100
      - conflict_penalty
      - pg_catalog.jsonb_array_length(unknown_factors)::integer * 8
      - case when report_row.verification_status = 'verified' then 0 else 15 end
      - case when report_row.latitude is not null and report_row.longitude is not null then 0 else 10 end
  ) + field_confidence);

  if hard_conflicts > 0 then review_reasons := review_reasons || pg_catalog.to_jsonb('Reports about this incident contradict each other'::text); end if;
  if pending_contradicting > 0 then review_reasons := review_reasons || pg_catalog.to_jsonb('A contradicting report is waiting for a match review'::text); end if;
  if confidence < 50 then review_reasons := review_reasons || pg_catalog.to_jsonb(('Confidence is low (' || confidence || '%)')::text); end if;
  if report_row.verification_status = 'disputed' then review_reasons := review_reasons || pg_catalog.to_jsonb('The report is disputed'::text); end if;

  return pg_catalog.jsonb_build_object(
    'priority', priority,
    'score', score,
    'confidence', confidence / 100.0,
    'factors', factors,
    'unknownFactors', unknown_factors,
    'assessedAt', assessed_at,
    'algorithmVersion', 'medha-rules-v4',
    'reviewRequired', jsonb_array_length(review_reasons) > 0,
    'reviewReasons', review_reasons
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. NIRIKSHA: one place, several spellings
-- ---------------------------------------------------------------------------

-- A comparison key for place names: consonants only, h dropped, c as k, w as v, doubles single.
-- Brahmavar, Brahamavara and Bramhavar give one key. Names with digits or other scripts, and names
-- with fewer than four consonants (too easy to confuse), are compared as written.
create function public.niriksha_place_key(p_name text) returns text
language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  plain text := lower(btrim(coalesce(p_name, '')));
  packed text := pg_catalog.regexp_replace(plain, '[ .,''-]+', '', 'g');
  bones text;
begin
  if packed !~ '^[a-z]+$' then return plain; end if;
  if packed in ('kaup', 'kapu') then return 'kaup'; end if;
  if packed in ('udupi', 'udipi') then return 'udupi'; end if;
  bones := pg_catalog.translate(packed, 'cwhaeiou', 'kv');
  bones := pg_catalog.regexp_replace(bones, '(.)\1+', '\1', 'g');
  return case when length(bones) >= 4 then bones else packed end;
end;
$$;
alter function public.niriksha_place_key(text) owner to postgres;
revoke all on function public.niriksha_place_key(text) from public, anon, authenticated;

create or replace function public.niriksha_score_pair(p_a text, p_b text, p_thresholds jsonb default null) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  a public.sanket_reports%rowtype;
  b public.sanket_reports%rowtype;
  th jsonb := coalesce(p_thresholds, public.niriksha_thresholds());
  both_coords boolean;
  dist numeric;
  same_locality boolean;
  same_taluk boolean;
  hours numeric;
  ta text[];
  tb text[];
  overlap numeric := 0;
  shared integer := 0;
  s_dist numeric := 0;
  s_cat numeric := 0;
  s_time numeric := 0;
  s_text numeric := 0;
  non_text numeric;
  total numeric;
  compat text;
  block text;
  band text;
  reasons jsonb := '[]'::jsonb;
begin
  select * into a from public.sanket_reports where id = p_a;
  select * into b from public.sanket_reports where id = p_b;
  if a.id is null or b.id is null then
    return pg_catalog.jsonb_build_object('band', 'distinct', 'block', 'missing_report', 'score', 0);
  end if;

  both_coords := a.latitude is not null and b.latitude is not null;
  if both_coords then
    dist := round(public.agent_haversine_km(a.latitude, a.longitude, b.latitude, b.longitude)::numeric, 3);
  end if;
  same_locality := public.niriksha_place_key(a.locality) = public.niriksha_place_key(b.locality) and lower(btrim(a.district)) = lower(btrim(b.district));
  same_taluk := lower(btrim(a.taluk)) = lower(btrim(b.taluk)) and lower(btrim(a.district)) = lower(btrim(b.district));
  hours := round(abs(extract(epoch from (a.created_at - b.created_at)))::numeric / 3600, 2);
  compat := case when a.category = b.category then 'same'
    when public.niriksha_categories_compatible(a.category::text, b.category::text) then 'compatible'
    else 'incompatible' end;

  if a.simulation_run_id is distinct from b.simulation_run_id then
    block := 'different_simulation_scope';
  elsif hours > (th ->> 'window_hours')::numeric then
    block := 'outside_time_window';
  elsif both_coords and dist > (th ->> 'block_km')::numeric then
    block := 'too_far_apart';
  elsif a.latitude is null and b.latitude is null and not same_locality then
    block := 'different_localities';
  end if;

  if both_coords then
    s_dist := case when dist <= 0.5 then 0.35 when dist <= 1 then 0.30 when dist <= 2 then 0.22 when dist <= 5 then 0.10 else 0 end;
    reasons := reasons || pg_catalog.to_jsonb(dist || ' km apart (+' || s_dist || ')');
  elsif same_locality then
    s_dist := 0.20;
    reasons := reasons || pg_catalog.to_jsonb('same locality ' || a.locality
      || case when lower(btrim(a.locality)) <> lower(btrim(b.locality)) then ' (also written ' || b.locality || ')' else '' end || ', no shared coordinates (+0.20)');
  elsif same_taluk then
    s_dist := 0.05;
    reasons := reasons || pg_catalog.to_jsonb('same taluk ' || a.taluk || ', no shared coordinates (+0.05)');
  end if;

  s_cat := case compat when 'same' then 0.20 when 'compatible' then 0.10 else 0 end;
  reasons := reasons || pg_catalog.to_jsonb(compat || ' category: ' || a.category || ' / ' || b.category || ' (+' || s_cat || ')');

  s_time := case when hours <= 6 then 0.15 when hours <= 24 then 0.10 when hours <= 72 then 0.05 else 0 end;
  reasons := reasons || pg_catalog.to_jsonb(hours || ' h apart (+' || s_time || ')');

  ta := public.niriksha_tokens(a.summary || ' ' || a.details);
  tb := public.niriksha_tokens(b.summary || ' ' || b.details);
  if cardinality(ta) > 0 and cardinality(tb) > 0 then
    overlap := round(
      (select count(*) from unnest(ta) x where x = any(tb))::numeric /
      (select count(distinct y) from unnest(ta || tb) y), 3);
  end if;
  select count(*) into shared from unnest(ta) x where x = any(tb);
  s_text := round(least(overlap, 0.6) * 0.5, 3);
  reasons := reasons || pg_catalog.to_jsonb('specific-word overlap ' || overlap || ' (+' || s_text || ')');

  non_text := s_dist + s_cat + s_time;
  total := least(non_text + s_text, 1);

  if block is not null then
    band := 'distinct';
  elsif compat = 'incompatible' then
    band := case when both_coords and dist <= 0.5 and hours <= 6 then 'possibly_related' else 'distinct' end;
    block := 'incompatible_category';
  elsif total >= (th ->> 'link_min_score')::numeric
        and non_text >= (th ->> 'link_min_non_text')::numeric
        and both_coords and dist <= (th ->> 'link_max_km')::numeric
        and shared >= 2 then
    band := 'link';
  elsif total >= (th ->> 'link_min_score')::numeric and both_coords and dist <= (th ->> 'link_max_km')::numeric then
    -- Close in place and time, but fewer than two specific details in common: never linked automatically.
    band := 'review';
    reasons := reasons || pg_catalog.to_jsonb('only ' || shared || ' specific detail(s) in common; kept for a person to decide');
  elsif total >= (th ->> 'review_min_score')::numeric then
    band := 'review';
  else
    band := 'distinct';
  end if;

  return pg_catalog.jsonb_build_object(
    'band', band, 'block', block, 'score', round(total, 3), 'nonText', round(non_text, 3),
    'text', s_text, 'textOverlap', overlap, 'sharedTerms', shared, 'distanceKm', dist, 'hoursApart', hours,
    'category', compat, 'reasons', reasons, 'thresholds', th);
end;
$$;

-- The locks use the same key, so reports about one place are still matched one at a time.
create or replace function public.niriksha_lock_area(p_report text) returns void
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  rep public.sanket_reports%rowtype;
  scope text;
  lat_cell integer;
  lon_cell integer;
  lock_key text;
begin
  select * into rep from public.sanket_reports where id = p_report;
  scope := coalesce(rep.simulation_run_id::text, 'real');
  for lock_key in
    select k from (
      select 'locality:' || scope || ':' || lower(btrim(rep.district)) || ':' || public.niriksha_place_key(rep.locality) as k
      union all
      select 'cell:' || scope || ':' || (floor(rep.latitude / 0.05)::integer + dy) || ':' || (floor(rep.longitude / 0.05)::integer + dx)
      from generate_series(-1, 1) as dy, generate_series(-1, 1) as dx
      where rep.latitude is not null
    ) keys order by k
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(lock_key, 0));
  end loop;
end;
$$;

commit;

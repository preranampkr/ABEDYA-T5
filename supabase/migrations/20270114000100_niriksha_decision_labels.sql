-- NIRIKSHA Phase 3: learning from officer decisions.
--
-- 1. niriksha_decision_labels: every officer judgement on a pair of reports becomes a labelled
--    example, append-only, with a snapshot of what NIRIKSHA saw. A confirmed match review is
--    'same'; a rejected one, or a report a person unlinked, is 'different'. Reviews the system closed
--    automatically (no reviewer) are not judgements and are not labelled. An automatic link nobody
--    undid is not a label either: silence is not proof.
-- 2. niriksha_calibration_report(): how officers decided, by band and by dimension pattern, with
--    counts. A rate is shown only once a group has at least 20 decisions.
-- 3. niriksha_threshold_proposal(): replays one-threshold changes against the officer labels with
--    the real scorer. It proposes a change only with at least 50 live decisions, and only if it adds
--    no wrong join that is not already there today; fewer wrong joins rank first, then more confirmed
--    duplicates joined. It never applies anything.
-- 4. niriksha_set_threshold(): an admin applies a proposal, with a reason, audited; refused if the
--    labels do not support the value.
--
-- Existing rows are not changed. Existing decisions are copied into the new table once, marked
-- 'backfill_recomputed' because their snapshot is computed now, not at the time of the decision.
begin;

-- ---------------------------------------------------------------------------
-- 1. Labels
-- ---------------------------------------------------------------------------
create table public.niriksha_decision_labels (
  id bigint generated always as identity primary key,
  -- No foreign keys to the decision tables, on purpose: a foreign key takes a lock on the row it
  -- points to, and recording a label must not lock rows the officer's decision is also locking (an
  -- unlink racing a primary replacement deadlocked). Labels are a record, like audit_records.
  report_id text not null,
  other_report_id text not null,
  incident_id text not null,
  label text not null check (label in ('same', 'different')),
  source text not null check (source in ('match_confirmed', 'match_rejected', 'unlinked')),
  was_auto_link boolean not null default false,       -- an unlink of a link NIRIKSHA made itself
  candidate_id bigint,
  membership_id bigint,
  decided_by uuid,
  decided_by_label text,
  note text,
  decided_at timestamptz not null,
  dataset text not null check (dataset in ('live', 'test_fixture', 'simulation')),
  pair jsonb not null,                                -- niriksha_score_pair at the time of the snapshot
  algorithm text,
  snapshot_kind text not null check (snapshot_kind in ('at_decision', 'backfill_recomputed')),
  supersedes bigint references public.niriksha_decision_labels(id),
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);
create index niriksha_decision_labels_pair on public.niriksha_decision_labels (report_id, incident_id, id desc);
create index niriksha_decision_labels_dataset on public.niriksha_decision_labels (dataset, decided_at);

alter table public.niriksha_decision_labels enable row level security;
revoke all on public.niriksha_decision_labels from public, anon, authenticated;
grant select on public.niriksha_decision_labels to authenticated;
create policy niriksha_decision_labels_staff_read on public.niriksha_decision_labels for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));

-- Records one label. Never raises: a label must not block the officer's decision itself.
create function public.niriksha_record_label(
  p_report text, p_other text, p_incident text, p_label text, p_source text, p_auto boolean,
  p_candidate bigint, p_membership bigint, p_by uuid, p_by_label text, p_note text, p_at timestamptz,
  p_snapshot text default 'at_decision')
returns bigint
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  pair jsonb;
  dataset text;
  prev bigint;
  new_id bigint;
begin
  begin
    pair := public.niriksha_score_pair(p_report, p_other);
  exception when others then
    pair := pg_catalog.jsonb_build_object('unavailable', true, 'error', sqlerrm);
  end;
  select public.ops_dataset_of(i.simulation_run_id, r.id, r.summary) into dataset
  from public.niriksha_incidents i, public.sanket_reports r where i.id = p_incident and r.id = p_report;
  select id into prev from public.niriksha_decision_labels
  where report_id = p_report and incident_id = p_incident order by id desc limit 1;
  insert into public.niriksha_decision_labels (report_id, other_report_id, incident_id, label, source, was_auto_link,
    candidate_id, membership_id, decided_by, decided_by_label, note, decided_at, dataset, pair, algorithm, snapshot_kind, supersedes)
  values (p_report, p_other, p_incident, p_label, p_source, coalesce(p_auto, false), p_candidate, p_membership, p_by, p_by_label,
    p_note, p_at, coalesce(dataset, 'live'), pair, pair ->> 'algorithm', p_snapshot, prev)
  returning id into new_id;
  return new_id;
exception when others then
  raise warning 'NIRIKSHA decision label not recorded for % / %: %', p_report, p_incident, sqlerrm;
  return null;
end;
$$;

-- A person confirmed or rejected a match review. Automatic closures have no reviewer: skipped.
create function public.niriksha_label_on_candidate() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.decision = 'pending' and new.decision in ('confirmed', 'rejected') and new.reviewed_by is not null then
    perform public.niriksha_record_label(new.report_id, new.matched_report_id, new.incident_id,
      case when new.decision = 'confirmed' then 'same' else 'different' end,
      case when new.decision = 'confirmed' then 'match_confirmed' else 'match_rejected' end, false,
      new.id, null, new.reviewed_by, null, new.review_note, coalesce(new.reviewed_at, pg_catalog.now()));
  end if;
  return null;
end;
$$;
create trigger niriksha_label_on_candidate after update of decision on public.niriksha_match_candidates
  for each row execute function public.niriksha_label_on_candidate();

-- A person unlinked a report from an incident: it was a different emergency.
create function public.niriksha_label_on_unlink() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  primary_report text;
begin
  if old.ended_at is null and new.ended_at is not null and new.end_reason = 'unlinked' then
    select m.report_id into primary_report
    from public.niriksha_incidents i join public.niriksha_incident_reports m on m.id = i.primary_membership_id
    where i.id = new.incident_id;
    if primary_report is not null and primary_report <> new.report_id then
      perform public.niriksha_record_label(new.report_id, primary_report, new.incident_id, 'different', 'unlinked',
        new.linked_by_kind = 'agent', null, new.id,
        nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid, new.ended_by, null, new.ended_at);
    end if;
  end if;
  return null;
end;
$$;
create trigger niriksha_label_on_unlink after update of ended_at on public.niriksha_incident_reports
  for each row execute function public.niriksha_label_on_unlink();

-- Existing decisions, once, in the order they were made (snapshot recomputed now, and marked so).
do $$
declare
  d record;
begin
  for d in
    select * from (
      select c.report_id, c.matched_report_id as other, c.incident_id,
        case when c.decision = 'confirmed' then 'same' else 'different' end as label,
        case when c.decision = 'confirmed' then 'match_confirmed' else 'match_rejected' end as source,
        false as auto, c.id as candidate, null::bigint as membership, c.reviewed_by as actor_id, null::text as actor_label,
        c.review_note as note, c.reviewed_at as decided_at
      from public.niriksha_match_candidates c
      where c.decision in ('confirmed', 'rejected') and c.reviewed_by is not null
      union all
      select m.report_id, p.report_id, m.incident_id, 'different', 'unlinked', m.linked_by_kind = 'agent',
        null, m.id, null, m.ended_by, null, m.ended_at
      from public.niriksha_incident_reports m
      join public.niriksha_incidents i on i.id = m.incident_id
      join public.niriksha_incident_reports p on p.id = i.primary_membership_id
      where m.end_reason = 'unlinked' and p.report_id <> m.report_id
    ) x order by decided_at, report_id
  loop
    perform public.niriksha_record_label(d.report_id, d.other, d.incident_id, d.label, d.source, d.auto,
      d.candidate, d.membership, d.actor_id, d.actor_label, d.note, d.decided_at, 'backfill_recomputed');
  end loop;
end;
$$;

create function public.niriksha_decision_labels_append_only() returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  raise exception 'niriksha_decision_labels is append-only: a changed decision adds a new row';
end;
$$;
create trigger niriksha_decision_labels_append_only before update or delete on public.niriksha_decision_labels
  for each row execute function public.niriksha_decision_labels_append_only();

-- ---------------------------------------------------------------------------
-- 2. Calibration report
-- ---------------------------------------------------------------------------
-- The current label of each pair: the latest row for (report, incident).
create function public.niriksha_current_labels() returns setof public.niriksha_decision_labels
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select distinct on (report_id, incident_id) * from public.niriksha_decision_labels
  order by report_id, incident_id, id desc
$$;

create function public.niriksha_calibration_report() returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  min_n constant integer := 20;
  result jsonb := '{}'::jsonb;
  ds text;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  foreach ds in array array['live', 'test_fixture', 'simulation'] loop
    result := result || pg_catalog.jsonb_build_object(ds, (
      with l as (select * from public.niriksha_current_labels() where dataset = ds),
      grouped as (
        select 'band' as kind, coalesce(pair ->> 'band', 'unknown') as grp, label from l
        union all
        select 'pattern', 'place ' || coalesce(pair -> 'dimensions' -> 'place' ->> 'verdict', '?')
          || ', people ' || coalesce(pair -> 'dimensions' -> 'people' ->> 'verdict', '?')
          || ', details ' || coalesce(pair -> 'dimensions' -> 'text' ->> 'verdict', '?'), label from l
      ), agg as (
        select kind, grp, count(*)::int as n, count(*) filter (where label = 'same')::int as same from grouped group by kind, grp
      )
      select pg_catalog.jsonb_build_object(
        'decisions', (select count(*) from l),
        'same', (select count(*) from l where label = 'same'),
        'different', (select count(*) from l where label = 'different'),
        'minimumForRate', min_n,
        'groups', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'kind', kind, 'group', grp, 'decisions', n, 'confirmedSame', same,
            'rate', case when n >= min_n then round(same::numeric / n, 2) end,
            'note', case when n < min_n then 'not enough decisions (' || n || ' of ' || min_n || ')' end)
          order by kind, n desc, grp) from agg), '[]'::jsonb),
        'wrongAutoJoins', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'reportId', report_id, 'incidentId', incident_id, 'otherReportId', other_report_id, 'decidedAt', decided_at,
            'by', decided_by_label, 'score', pair -> 'score', 'distanceKm', pair -> 'distanceKm', 'reasons', pair -> 'reasons',
            'snapshot', snapshot_kind) order by decided_at desc)
          from l where source = 'unlinked' and was_auto_link), '[]'::jsonb))));
  end loop;
  return result || pg_catalog.jsonb_build_object('thresholds', public.niriksha_thresholds(),
    'note', 'Officer decisions on pairs. Rates appear only for groups with at least ' || min_n || ' decisions. '
      || 'An automatic link nobody undid is not counted as correct.');
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Threshold proposal (never applies anything)
-- ---------------------------------------------------------------------------
-- How the scorer would decide every current live label under the given thresholds.
create function public.niriksha_replay_thresholds(p_thresholds jsonb) returns jsonb
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  with l as (select * from public.niriksha_current_labels() where dataset = 'live'),
  r as (select l.id, l.label, public.niriksha_score_pair(l.report_id, l.other_report_id, p_thresholds) ->> 'band' as band from l)
  select pg_catalog.jsonb_build_object(
    'decisions', count(*),
    'sameJoined', count(*) filter (where label = 'same' and band = 'link'),
    'sameNotJoined', count(*) filter (where label = 'same' and band <> 'link'),
    'wrongJoins', count(*) filter (where label = 'different' and band = 'link'),
    'wrongLabelIds', coalesce(pg_catalog.jsonb_agg(id order by id) filter (where label = 'different' and band = 'link'), '[]'::jsonb))
  from r
$$;

create function public.niriksha_threshold_options() returns table (guard text, value numeric)
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  values ('link_min_score', 0.65), ('link_min_score', 0.70), ('link_min_score', 0.80), ('link_min_score', 0.85),
         ('link_min_non_text', 0.45), ('link_min_non_text', 0.50), ('link_min_non_text', 0.60),
         ('link_max_km', 0.5), ('link_max_km', 1.5)
$$;

create function public.niriksha_threshold_proposal() returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  min_live constant integer := 50;
  th jsonb := public.niriksha_thresholds();
  live integer;
  now_eval jsonb;
  options jsonb := '[]'::jsonb;
  best jsonb;
  o record;
  e jsonb;
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    raise exception 'Admin access is required' using errcode = '42501';
  end if;
  select count(*) into live from public.niriksha_current_labels() where dataset = 'live';
  if live < min_live then
    return pg_catalog.jsonb_build_object('status', 'not_enough_decisions', 'liveDecisions', live, 'needed', min_live,
      'thresholds', th, 'message', 'Not enough officer decisions on live reports to propose a change ('
        || live || ' of ' || min_live || '). Test and simulated decisions are never used.');
  end if;
  now_eval := public.niriksha_replay_thresholds(th);
  for o in select * from public.niriksha_threshold_options() loop
    continue when (th ->> o.guard)::numeric = o.value;
    e := public.niriksha_replay_thresholds(pg_catalog.jsonb_set(th, array[o.guard], pg_catalog.to_jsonb(o.value)));
    -- Safe only if every wrong join it would make is one the current thresholds already make.
    e := e || pg_catalog.jsonb_build_object('addsWrongJoin', not ((now_eval -> 'wrongLabelIds') @> (e -> 'wrongLabelIds')));
    options := options || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('guard', o.guard, 'from', th -> o.guard, 'to', o.value) || e);
    if not (e ->> 'addsWrongJoin')::boolean
       and ((e ->> 'wrongJoins')::int < (now_eval ->> 'wrongJoins')::int
            or ((e ->> 'wrongJoins')::int = (now_eval ->> 'wrongJoins')::int and (e ->> 'sameJoined')::int > (now_eval ->> 'sameJoined')::int))
       and (best is null
            or (e ->> 'wrongJoins')::int < (best ->> 'wrongJoins')::int
            or ((e ->> 'wrongJoins')::int = (best ->> 'wrongJoins')::int and (e ->> 'sameJoined')::int > (best ->> 'sameJoined')::int)) then
      best := pg_catalog.jsonb_build_object('guard', o.guard, 'from', th -> o.guard, 'to', o.value) || e;
    end if;
  end loop;
  return pg_catalog.jsonb_build_object(
    'status', case when best is null then 'no_better_option' else 'proposal' end,
    'liveDecisions', live, 'thresholds', th, 'now', now_eval, 'options', options, 'proposal', best,
    'message', case when best is null
      then 'No single change removes a wrong join or joins more confirmed duplicates without adding a wrong join. Keep the current thresholds.'
      else 'Proposal only. Before applying, run the accuracy test with ABHEDYA_ACCURACY_THRESHOLDS set to the new value; '
        || 'apply with niriksha_set_threshold, which an admin calls with a reason.' end);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Applying a change: an admin, a reason, audited, and supported by the labels
-- ---------------------------------------------------------------------------
create function public.niriksha_set_threshold(p_guard text, p_value numeric, p_reason text) returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  th jsonb;
  e jsonb;
  now_eval jsonb;
  previous jsonb;
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Admin access is required.');
  end if;
  if length(pg_catalog.btrim(coalesce(p_reason, ''))) < 10 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'Give a reason (at least 10 characters).');
  end if;
  if not exists (select 1 from public.niriksha_threshold_options() o where o.guard = p_guard and o.value = p_value) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'Only the values the proposal considers can be set: ' || (select string_agg(guard || '=' || value, ', ') from public.niriksha_threshold_options())
        || ', or the original value.');
  end if;
  th := public.niriksha_thresholds();
  now_eval := public.niriksha_replay_thresholds(th);
  e := public.niriksha_replay_thresholds(pg_catalog.jsonb_set(th, array[p_guard], pg_catalog.to_jsonb(p_value)));
  if (e ->> 'decisions')::int < 50 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_enough_decisions', 'message',
      'Not enough officer decisions on live reports (' || (e ->> 'decisions') || ' of 50).');
  end if;
  if not ((now_eval -> 'wrongLabelIds') @> (e -> 'wrongLabelIds')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'unsafe', 'message',
      'With this value, pairs officers judged different would join automatically that do not join today.');
  end if;
  select guards into previous from public.execution_policies where action_type = 'niriksha.consolidate_report' for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'policy_not_found');
  end if;
  update public.execution_policies
  set guards = pg_catalog.jsonb_set(coalesce(guards, '{}'::jsonb), array[p_guard], pg_catalog.to_jsonb(p_value)),
      updated_by = auth.uid(), updated_at = pg_catalog.now()
  where action_type = 'niriksha.consolidate_report';
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'niriksha_threshold_changed', 'execution_policy', 'niriksha.consolidate_report',
    pg_catalog.jsonb_build_object('guard', p_guard, 'from', previous -> p_guard, 'to', p_value,
      'reason', pg_catalog.btrim(p_reason), 'evidence', e));
  return pg_catalog.jsonb_build_object('ok', true, 'guard', p_guard, 'from', previous -> p_guard, 'to', p_value, 'evidence', e);
end;
$$;

-- ---------------------------------------------------------------------------
-- Ownership and grants
-- ---------------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'niriksha_record_label(text,text,text,text,text,boolean,bigint,bigint,uuid,text,text,timestamptz,text)',
    'niriksha_label_on_candidate()', 'niriksha_label_on_unlink()', 'niriksha_decision_labels_append_only()',
    'niriksha_current_labels()', 'niriksha_replay_thresholds(jsonb)', 'niriksha_threshold_options()'
  ] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['niriksha_calibration_report()', 'niriksha_threshold_proposal()', 'niriksha_set_threshold(text,numeric,text)'] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end;
$$;

commit;

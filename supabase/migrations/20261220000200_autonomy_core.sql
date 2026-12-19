begin;

-- ============================================================================
-- Autonomy core: one implementation of each consequential operation, callable
-- by a human (through the existing public RPC) or by the autonomy executor
-- (as an agent principal). The public RPCs keep their signatures, grants and
-- results; they now check the caller and delegate to a *_core function that
-- holds the same locks, checks and writes. Core functions are granted to no
-- client role.
--
-- Also adds:
--   * audit_records.actor_kind / actor_label (human, agent or system actors);
--   * simulation runs, and simulation tags on incidents and response units, so
--     simulated and real entities can never be mixed in one dispatch.
-- No existing rows are changed.
-- ============================================================================

alter table public.audit_records
  add column actor_kind text not null default 'human'
    check (actor_kind in ('human', 'agent', 'system')),
  add column actor_label text;

create table public.simulation_runs (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  scenario text not null check (length(pg_catalog.btrim(scenario)) between 1 and 200),
  status text not null default 'running' check (status in ('running', 'completed', 'aborted')),
  started_by uuid references public.user_profiles(id) on delete set null,
  started_at timestamptz not null default pg_catalog.now(),
  ended_at timestamptz,
  notes jsonb not null default '{}'::jsonb
);
alter table public.simulation_runs enable row level security;
create policy simulation_runs_helper_read on public.simulation_runs
  for select to authenticated using (public.has_active_role('helper') or public.has_active_role('admin'));
grant select on public.simulation_runs to authenticated;

alter table public.sanket_reports
  add column simulation_run_id uuid references public.simulation_runs(id) on delete restrict;
alter table public.sena_response_units
  add column simulation_run_id uuid references public.simulation_runs(id) on delete restrict;
create index sanket_reports_simulation_idx on public.sanket_reports (simulation_run_id) where simulation_run_id is not null;
create index sena_units_simulation_idx on public.sena_response_units (simulation_run_id) where simulation_run_id is not null;

-- A verification is attributed either to a person (verified_by) or, when an
-- execution policy let TATPAR verify on its own, to that agent by name.
-- Existing rows all have verified_by set, so they still satisfy the rule.
alter table public.sanket_reports add column verified_by_agent text
  check (verified_by_agent is null or verified_by_agent in ('TATPAR agent'));
alter table public.sanket_reports drop constraint sanket_reports_verification_consistency;
alter table public.sanket_reports add constraint sanket_reports_verification_consistency check (
  (verification_status = 'verified' and verified_at is not null
    and (verified_by is not null or verified_by_agent is not null)) or
  (verification_status <> 'verified')
);

-- ----------------------------------------------------------------------------
-- SANKET lifecycle: allow agent actors (unchanged otherwise from 20261219000100)
-- ----------------------------------------------------------------------------
create or replace function public.sena_advance_sanket_report(
  p_report_id text,
  p_target public.sanket_status,
  p_actor uuid,
  p_actor_label text,
  p_note text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  path public.sanket_status[] := array[
    'submitted', 'incoming', 'under_review', 'assigned', 'in_progress', 'resolved'
  ]::public.sanket_status[];
  current_status public.sanket_status;
  current_idx integer;
  target_idx integer;
  step integer;
begin
  -- Callers already hold this row lock; taking it again is harmless.
  select status into current_status
  from public.sanket_reports
  where id = p_report_id
  for update;
  if not found then
    raise exception 'SANKET report % not found', p_report_id;
  end if;

  current_idx := pg_catalog.array_position(path, current_status);
  target_idx := pg_catalog.array_position(path, p_target);
  if target_idx is null then
    raise exception 'Unsupported SANKET target status %', p_target;
  end if;
  if current_idx is null or current_idx >= target_idx then
    -- Already there or beyond (or a status outside the path, e.g. closed): no change.
    return pg_catalog.jsonb_build_object('from', current_status, 'to', current_status, 'steps', 0);
  end if;

  for step in current_idx + 1 .. target_idx loop
    -- An assignment names the human helper who owns the report. Agent and
    -- simulated-field changes have no human actor, so none is recorded; the
    -- dispatch order still names the unit and the agent that committed it.
    if path[step] = 'assigned' and p_actor is not null and not exists (
      select 1 from public.sanket_report_assignments
      where report_id = p_report_id and ended_at is null
    ) then
      insert into public.sanket_report_assignments
        (report_id, helper_id, assigned_by, note, helper_name_snapshot)
      values (p_report_id, p_actor, p_actor, p_note, p_actor_label);
    end if;
    insert into public.sanket_report_status_history
      (report_id, from_status, to_status, actor_id, actor_label_snapshot, note)
    values (p_report_id, path[step - 1], path[step], p_actor, p_actor_label, p_note);
  end loop;

  update public.sanket_reports set status = p_target where id = p_report_id;
  insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
  values (p_actor, 'report_status_changed', 'sanket_report', p_report_id,
    pg_catalog.jsonb_build_object('from', current_status, 'to', p_target, 'via', 'sena'));

  return pg_catalog.jsonb_build_object(
    'from', current_status, 'to', p_target, 'steps', target_idx - current_idx);
end;
$$;

-- ----------------------------------------------------------------------------
-- SENA / RAKSHA: commit assignment
-- ----------------------------------------------------------------------------
create function public.sena_commit_assignment_core(
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text,
  p_incident_id text,
  p_unit_id text,
  p_priority text,
  p_mission_brief text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  existing_order public.sena_dispatch_orders%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  report_change jsonb;
  brief text := pg_catalog.btrim(coalesce(p_mission_brief, ''));
  dispatch_id text;
  now_at timestamptz := pg_catalog.now();
begin
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' or coalesce(pg_catalog.btrim(p_unit_id), '') = '' then
    return public.sena_dispatch_error('invalid_input', 'incidentId and unitId are required.');
  end if;
  if p_priority is null or p_priority not in ('critical', 'high', 'medium', 'low') then
    return public.sena_dispatch_error('invalid_input', 'priority must be critical, high, medium or low.');
  end if;
  if length(brief) = 0 or length(brief) > 2000 then
    return public.sena_dispatch_error('invalid_input',
      'missionBrief is required and must be at most 2000 characters.');
  end if;

  -- Lock order everywhere: incident first, then response unit(s) by id.
  select * into report_row
  from public.sanket_reports
  where id = p_incident_id and origin_kind = 'user_submission'
  for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if report_row.verification_status <> 'verified' or report_row.status in ('resolved', 'closed') then
    return public.sena_dispatch_error('incident_not_eligible',
      'Only verified incidents that are not resolved or closed can be dispatched.',
      pg_catalog.jsonb_build_object('verificationStatus', report_row.verification_status,
        'status', report_row.status));
  end if;

  select * into existing_order
  from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned');
  if found then
    return public.sena_dispatch_error('incident_already_dispatched',
      'This incident already has an active dispatch order. Use an approved reassignment to change the unit.',
      pg_catalog.jsonb_build_object('orderId', existing_order.id, 'unitId', existing_order.unit_id));
  end if;

  select * into unit_row
  from public.sena_response_units
  where id = p_unit_id
  for update;
  if not found then
    return public.sena_dispatch_error('unit_not_found', 'Response unit not found.',
      pg_catalog.jsonb_build_object('unitId', p_unit_id));
  end if;
  if unit_row.simulation_run_id is distinct from report_row.simulation_run_id then
    return public.sena_dispatch_error('simulation_mismatch',
      'Simulated and real incidents and units can never be combined in one dispatch.',
      pg_catalog.jsonb_build_object('incidentSimulationRunId', report_row.simulation_run_id,
        'unitSimulationRunId', unit_row.simulation_run_id));
  end if;
  if unit_row.status <> 'available' or unit_row.assigned_incident_id is not null
     or exists (
       select 1 from public.sena_dispatch_orders
       where unit_id = p_unit_id and status not in ('resolved', 'reassigned')
     ) then
    return public.sena_dispatch_error('unit_unavailable', 'Response unit is not available.',
      pg_catalog.jsonb_build_object('unitId', unit_row.id, 'unitStatus', unit_row.status,
        'assignedIncidentId', unit_row.assigned_incident_id));
  end if;

  dispatch_id := public.sena_new_dispatch_id();

  begin
    insert into public.sena_dispatch_orders (
      id, incident_id, unit_id, unit_name, status, priority, mission_brief,
      dispatched_at, updated_at, assigned_by_id, assigned_by, field_logs, outcome
    ) values (
      dispatch_id, report_row.id, unit_row.id, unit_row.name, 'dispatched', p_priority, brief,
      now_at, now_at, p_actor, p_actor_label,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'id', dispatch_id || '-log-1',
        'at', now_at,
        'by', p_actor_label,
        'text', 'Unit ' || unit_row.name || ' dispatched with order: "' || brief || '"',
        'stage', 'dispatched'
      )),
      null
    )
    returning * into order_row;

    update public.sena_response_units
    set status = 'deployed', assigned_incident_id = report_row.id, updated_at = now_at
    where id = unit_row.id;

    report_change := public.sena_advance_sanket_report(
      report_row.id, 'in_progress', p_actor, p_actor_label,
      'SENA order ' || dispatch_id || ': ' || unit_row.name || ' dispatched');

    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (p_actor, p_actor_kind, p_actor_label, 'sena_unit_dispatched', 'sena_dispatch_order', order_row.id,
      pg_catalog.jsonb_build_object(
        'incident_id', report_row.id,
        'unit_id', unit_row.id,
        'priority', p_priority,
        'unit_status', pg_catalog.jsonb_build_object('from', unit_row.status, 'to', 'deployed'),
        'report_status', report_change
      ));
  exception when unique_violation then
    return public.sena_dispatch_error('unit_unavailable',
      'The response unit or incident was claimed by another active dispatch order.',
      pg_catalog.jsonb_build_object('unitId', unit_row.id, 'incidentId', report_row.id));
  end;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'order', pg_catalog.to_jsonb(order_row),
    'incidentStatus', report_change ->> 'to',
    'previousIncidentStatus', report_row.status
  );
end;
$$;

create or replace function public.sena_commit_assignment(
  p_incident_id text,
  p_unit_id text,
  p_priority text,
  p_mission_brief text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to dispatch units.');
  end if;
  return public.sena_commit_assignment_core(
    actor, 'human',
    (select coalesce(display_name, 'Operator') from public.user_profiles where id = actor),
    p_incident_id, p_unit_id, p_priority, p_mission_brief);
end;
$$;

-- ----------------------------------------------------------------------------
-- SENA / RAKSHA: resolve dispatch
-- ----------------------------------------------------------------------------
create function public.sena_resolve_dispatch_core(
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text,
  p_incident_id text,
  p_note text,
  p_outcome jsonb,
  p_expected_order_id text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  resolved_order public.sena_dispatch_orders%rowtype;
  report_change jsonb;
  note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  outcome_notes text;
  rescued integer;
  assisted integer;
  now_at timestamptz := pg_catalog.now();
begin
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' then
    return public.sena_dispatch_error('invalid_input', 'incidentId is required.');
  end if;
  if note is not null and length(note) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'note must be at most 1000 characters.');
  end if;
  if p_outcome is not null and pg_catalog.jsonb_typeof(p_outcome) <> 'object' then
    return public.sena_dispatch_error('invalid_input', 'outcome must be an object.');
  end if;
  if (p_outcome ->> 'rescuedCount') is not null and (p_outcome ->> 'rescuedCount') !~ '^[0-9]{1,7}$' then
    return public.sena_dispatch_error('invalid_input', 'outcome.rescuedCount must be a non-negative whole number.');
  end if;
  if (p_outcome ->> 'assistedCount') is not null and (p_outcome ->> 'assistedCount') !~ '^[0-9]{1,7}$' then
    return public.sena_dispatch_error('invalid_input', 'outcome.assistedCount must be a non-negative whole number.');
  end if;
  rescued := coalesce((p_outcome ->> 'rescuedCount')::integer, 0);
  assisted := coalesce((p_outcome ->> 'assistedCount')::integer, 0);
  outcome_notes := coalesce(nullif(pg_catalog.btrim(coalesce(p_outcome ->> 'notes', '')), ''), note);
  if outcome_notes is not null and length(outcome_notes) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'outcome.notes must be at most 1000 characters.');
  end if;

  select * into report_row
  from public.sanket_reports
  where id = p_incident_id and origin_kind = 'user_submission'
  for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;

  select * into order_row
  from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned')
  for update;
  if not found then
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch order to resolve.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if p_expected_order_id is not null and order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order',
      'The active dispatch order has changed. Reload before resolving it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;

  perform 1 from public.sena_response_units where id = order_row.unit_id for update;

  update public.sena_dispatch_orders
  set status = 'resolved',
      updated_at = now_at,
      outcome = pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
        'rescuedCount', rescued,
        'assistedCount', assisted,
        'notes', outcome_notes,
        'completedAt', now_at
      )),
      field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
          'at', now_at,
          'by', p_actor_label,
          'text', coalesce(note, 'Mission resolved'),
          'stage', 'resolved'
        ))
  where id = order_row.id
  returning * into resolved_order;

  update public.sena_response_units
  set status = 'available', assigned_incident_id = null, updated_at = now_at
  where id = order_row.unit_id and assigned_incident_id = report_row.id;

  report_change := public.sena_advance_sanket_report(
    report_row.id, 'resolved', p_actor, p_actor_label,
    coalesce(note, 'SENA order ' || order_row.id || ' resolved'));

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, p_actor_kind, p_actor_label, 'sena_dispatch_resolved', 'sena_dispatch_order', order_row.id,
    pg_catalog.jsonb_build_object(
      'incident_id', report_row.id,
      'unit_id', order_row.unit_id,
      'previous_order_status', order_row.status,
      'rescued_count', rescued,
      'assisted_count', assisted,
      'report_status', report_change
    ));

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'order', pg_catalog.to_jsonb(resolved_order),
    'incidentStatus', report_change ->> 'to',
    'previousIncidentStatus', report_row.status
  );
end;
$$;

create or replace function public.sena_resolve_dispatch(
  p_incident_id text,
  p_note text default null,
  p_outcome jsonb default null,
  p_expected_order_id text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to resolve dispatches.');
  end if;
  return public.sena_resolve_dispatch_core(
    actor, 'human',
    (select coalesce(display_name, 'Operator') from public.user_profiles where id = actor),
    p_incident_id, p_note, p_outcome, p_expected_order_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- SENA / RAKSHA: stage changes
-- ----------------------------------------------------------------------------
create function public.sena_update_dispatch_stage_core(
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text,
  p_incident_id text,
  p_stage text,
  p_note text,
  p_expected_order_id text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  order_row public.sena_dispatch_orders%rowtype;
  updated_row public.sena_dispatch_orders%rowtype;
  note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  now_at timestamptz := pg_catalog.now();
begin
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' then
    return public.sena_dispatch_error('invalid_input', 'incidentId is required.');
  end if;
  if p_stage is null or p_stage not in
     ('pending_dispatch', 'dispatched', 'en_route', 'on_scene', 'operation_underway') then
    return public.sena_dispatch_error('invalid_input',
      'stage must be pending_dispatch, dispatched, en_route, on_scene or operation_underway. Use sena_resolve_dispatch to resolve.');
  end if;
  if note is not null and length(note) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'note must be at most 1000 characters.');
  end if;

  perform 1 from public.sanket_reports where id = p_incident_id for update;

  select * into order_row
  from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned')
  for update;
  if not found then
    if exists (select 1 from public.sena_dispatch_orders where incident_id = p_incident_id and status = 'resolved') then
      return public.sena_dispatch_error('order_closed', 'The dispatch order for this incident is resolved and cannot change stage.',
        pg_catalog.jsonb_build_object('incidentId', p_incident_id));
    end if;
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch order.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if p_expected_order_id is not null and order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order',
      'The active dispatch order has changed. Reload before updating it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;

  update public.sena_dispatch_orders
  set status = p_stage,
      updated_at = now_at,
      field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
          'at', now_at,
          'by', p_actor_label,
          'text', coalesce(note, 'Stage transitioned to ' || p_stage),
          'stage', p_stage
        ))
  where id = order_row.id
  returning * into updated_row;

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, p_actor_kind, p_actor_label, 'sena_dispatch_stage_changed', 'sena_dispatch_order', order_row.id,
    pg_catalog.jsonb_build_object('incident_id', p_incident_id, 'from', order_row.status, 'to', p_stage));

  return pg_catalog.jsonb_build_object('ok', true, 'order', pg_catalog.to_jsonb(updated_row));
end;
$$;

create or replace function public.sena_update_dispatch_stage(
  p_incident_id text,
  p_stage text,
  p_note text default null,
  p_expected_order_id text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to change dispatch stages.');
  end if;
  return public.sena_update_dispatch_stage_core(
    actor, 'human',
    (select coalesce(display_name, 'Operator') from public.user_profiles where id = actor),
    p_incident_id, p_stage, p_note, p_expected_order_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- MEDHA / TATPAR: authoritative assessment and verification
-- ----------------------------------------------------------------------------
create function public.medha_assess_core(p_report_id text)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  assessment jsonb;
begin
  perform 1 from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission'
  for update;
  if not found then raise exception 'Operational SANKET report % not found', p_report_id; end if;
  assessment := public.medha_calculate_priority(p_report_id);

  insert into public.medha_incident_analysis (
    report_id, algorithm_version, suggested_priority, score, confidence, factors, assessed_at
  ) values (
    p_report_id,
    assessment ->> 'algorithmVersion',
    assessment ->> 'priority',
    (assessment ->> 'score')::integer,
    (assessment ->> 'confidence')::numeric,
    pg_catalog.jsonb_build_object(
      'factors', assessment -> 'factors',
      'unknownFactors', assessment -> 'unknownFactors'
    ),
    (assessment ->> 'assessedAt')::timestamptz
  )
  on conflict (report_id) do update set
    algorithm_version = excluded.algorithm_version,
    suggested_priority = excluded.suggested_priority,
    score = excluded.score,
    confidence = excluded.confidence,
    factors = excluded.factors,
    assessed_at = excluded.assessed_at;
  return assessment;
end;
$$;

create or replace function public.refresh_medha_analyses(p_report_ids text[])
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_id text;
begin
  if auth.uid() is null or not (
    public.has_active_role('helper') or public.has_active_role('admin')
  ) then
    raise exception 'Approved, active reviewer access is required';
  end if;
  if p_report_ids is null or pg_catalog.cardinality(p_report_ids) > 5000
     or array_position(p_report_ids, null) is not null
     or cardinality(p_report_ids) <> (
       select count(distinct value) from pg_catalog.unnest(p_report_ids) as ids(value)
     ) then
    raise exception 'Report IDs must be a non-null array of at most 5000 unique IDs';
  end if;

  foreach report_id in array p_report_ids
  loop
    perform public.medha_assess_core(report_id);
  end loop;
end;
$$;

create function public.medha_review_core(
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text,
  p_report_id text,
  p_action text,
  p_note text
)
returns void
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
begin
  if p_action not in ('verified', 'request_information')
     or nullif(pg_catalog.btrim(p_note), '') is null
     or length(pg_catalog.btrim(p_note)) > 1000 then
    raise exception 'A valid review action and note are required';
  end if;
  select * into report_row from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission' for update;
  if not found then raise exception 'Incident not found'; end if;

  if p_action = 'verified' then
    update public.sanket_reports
    set verification_status = 'verified', verified_by = p_actor, verified_at = pg_catalog.now(),
        verified_by_agent = case when p_actor is null and p_actor_kind = 'agent' then p_actor_label end
    where id = p_report_id;
  end if;
  insert into public.medha_review_history (report_id, reviewer_id, action, note, changed_fields)
  values (p_report_id, p_actor, p_action, pg_catalog.btrim(p_note),
    jsonb_build_object('verification_status',
      case when p_action = 'verified' then 'verified' else report_row.verification_status::text end,
      'actor_kind', p_actor_kind, 'actor_label', p_actor_label));
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, p_actor_kind, p_actor_label, 'medha_' || p_action, 'sanket_report', p_report_id,
    jsonb_build_object('note', pg_catalog.btrim(p_note)));
end;
$$;

create or replace function public.record_medha_review(
  p_report_id text,
  p_action text,
  p_note text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (
    public.has_active_role('helper') or public.has_active_role('admin')
  ) then
    raise exception 'Approved, active reviewer access is required';
  end if;
  perform public.medha_review_core(
    auth.uid(), 'human',
    (select coalesce(display_name, 'Reviewer') from public.user_profiles where id = auth.uid()),
    p_report_id, p_action, p_note);
end;
$$;

-- ----------------------------------------------------------------------------
-- Ownership and grants: cores are internal; public wrappers keep their grants.
-- ----------------------------------------------------------------------------
alter function public.sena_commit_assignment_core(uuid, text, text, text, text, text, text) owner to postgres;
alter function public.sena_resolve_dispatch_core(uuid, text, text, text, text, jsonb, text) owner to postgres;
alter function public.sena_update_dispatch_stage_core(uuid, text, text, text, text, text, text) owner to postgres;
alter function public.medha_assess_core(text) owner to postgres;
alter function public.medha_review_core(uuid, text, text, text, text, text) owner to postgres;
alter function public.refresh_medha_analyses(text[]) owner to postgres;
alter function public.record_medha_review(text, text, text) owner to postgres;

revoke all on function public.sena_commit_assignment_core(uuid, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.sena_resolve_dispatch_core(uuid, text, text, text, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.sena_update_dispatch_stage_core(uuid, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.medha_assess_core(text) from public, anon, authenticated;
revoke all on function public.medha_review_core(uuid, text, text, text, text, text) from public, anon, authenticated;

commit;

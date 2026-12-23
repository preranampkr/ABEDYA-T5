-- Dispatch cancellation with a recorded reason.
--
-- A person (active helper or admin) can stand down an active dispatch with a reason of at least
-- 10 characters. The order becomes 'cancelled' (a closed state, like resolved or reassigned),
-- the unit is released, the report returns to under_review so it can be dispatched again, the
-- responder's assignment ends, and an audit record keeps the reason. It is idempotent
-- (ops_mutation_receipts), checks the dataset, and refuses a stale order. Locks are taken in
-- the same order as every other dispatch function (report, order, unit).
-- 'dispatch.cancelled' is emitted for SANDESH; the citizen gets an in-app notice without the
-- internal reason.
--
-- Every function that decides whether an order is active is redefined from its latest
-- definition with 'cancelled' added to the closed states (no other change), and the two
-- one-active-order indexes are rebuilt the same way.
--
-- Forward-only. No existing record changes.
begin;

alter table public.sena_dispatch_orders drop constraint sena_dispatch_orders_status_check;
alter table public.sena_dispatch_orders add constraint sena_dispatch_orders_status_check check (status in (
  'pending_dispatch', 'dispatched', 'en_route', 'on_scene', 'operation_underway', 'resolved', 'reassigned', 'cancelled'));
alter table public.sena_dispatch_orders
  add column cancelled_at timestamptz,
  add column cancelled_by uuid references public.user_profiles(id) on delete restrict,
  add column cancelled_by_label text,
  add column cancellation_reason text,
  add constraint sena_dispatch_orders_cancellation_shape check (
    (status = 'cancelled') = (cancelled_at is not null)
    and (cancelled_at is null or (cancelled_by_label is not null and length(pg_catalog.btrim(coalesce(cancellation_reason, ''))) between 10 and 1000)));

drop index public.sena_dispatch_one_active_order_per_incident;
drop index public.sena_dispatch_one_active_order_per_unit;
create unique index sena_dispatch_one_active_order_per_incident on public.sena_dispatch_orders (incident_id)
  where status not in ('resolved', 'reassigned', 'cancelled');
create unique index sena_dispatch_one_active_order_per_unit on public.sena_dispatch_orders (unit_id)
  where status not in ('resolved', 'reassigned', 'cancelled');

alter table public.ops_mutation_receipts drop constraint ops_mutation_receipts_operation_check;
alter table public.ops_mutation_receipts add constraint ops_mutation_receipts_operation_check
  check (operation in ('decide_action', 'dispatch', 'submit_report', 'field_update', 'claim_incident', 'dismiss_report', 'cancel_dispatch'));

-- medha_calculate_priority: latest definition from 20261228000100_tatpar_field_evidence.sql; 'cancelled' is a closed order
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
      - pg_catalog.jsonb_array_length(unknown_factors)::integer * 8
      - case when report_row.verification_status = 'verified' then 0 else 15 end
      - case when report_row.latitude is not null and report_row.longitude is not null then 0 else 10 end
  ) + field_confidence);

  return pg_catalog.jsonb_build_object(
    'priority', priority,
    'score', score,
    'confidence', confidence / 100.0,
    'factors', factors,
    'unknownFactors', unknown_factors,
    'assessedAt', assessed_at,
    'algorithmVersion', 'medha-rules-v2'
  );
end;
$$;

-- sena_reassign_unit: latest definition from 20261218000100_sena_dispatch_integrity.sql; 'cancelled' is a closed order
create or replace function public.sena_reassign_unit(
  p_incident_id text,
  p_expected_order_id text,
  p_new_unit_id text,
  p_reason text,
  p_mission_brief text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  actor_label text;
  report_row public.sanket_reports%rowtype;
  old_order public.sena_dispatch_orders%rowtype;
  new_unit public.sena_response_units%rowtype;
  closed_order public.sena_dispatch_orders%rowtype;
  new_order public.sena_dispatch_orders%rowtype;
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  brief text;
  new_id text;
  now_at timestamptz := pg_catalog.now();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to reassign units.');
  end if;
  if coalesce(pg_catalog.btrim(p_incident_id), '') = ''
     or coalesce(pg_catalog.btrim(p_expected_order_id), '') = ''
     or coalesce(pg_catalog.btrim(p_new_unit_id), '') = '' then
    return public.sena_dispatch_error('invalid_input',
      'incidentId, expectedOrderId and newUnitId are required.');
  end if;
  if length(reason) < 10 or length(reason) > 1000 then
    return public.sena_dispatch_error('approval_required',
      'Reassignment needs an approval reason of 10 to 1000 characters.');
  end if;

  select * into report_row
  from public.sanket_reports
  where id = p_incident_id and origin_kind = 'user_submission'
  for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;

  select * into old_order
  from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled')
  for update;
  if not found then
    return public.sena_dispatch_error('no_active_dispatch',
      'This incident has no active dispatch order to reassign.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if old_order.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order',
      'The active dispatch order has changed. Reload and review it before approving a reassignment.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', old_order.id));
  end if;
  if old_order.unit_id = p_new_unit_id then
    return public.sena_dispatch_error('invalid_input', 'The replacement unit is already assigned to this order.');
  end if;

  -- Lock both units in id order so concurrent reassignments cannot deadlock.
  perform 1 from public.sena_response_units
  where id in (old_order.unit_id, p_new_unit_id)
  order by id
  for update;

  select * into new_unit from public.sena_response_units where id = p_new_unit_id;
  if not found then
    return public.sena_dispatch_error('unit_not_found', 'Replacement response unit not found.',
      pg_catalog.jsonb_build_object('unitId', p_new_unit_id));
  end if;
  if new_unit.status <> 'available' or new_unit.assigned_incident_id is not null
     or exists (
       select 1 from public.sena_dispatch_orders
       where unit_id = p_new_unit_id and status not in ('resolved', 'reassigned', 'cancelled')
     ) then
    return public.sena_dispatch_error('unit_unavailable', 'Replacement response unit is not available.',
      pg_catalog.jsonb_build_object('unitId', new_unit.id, 'unitStatus', new_unit.status,
        'assignedIncidentId', new_unit.assigned_incident_id));
  end if;

  brief := coalesce(nullif(pg_catalog.btrim(p_mission_brief), ''), old_order.mission_brief);
  if length(brief) > 2000 then
    return public.sena_dispatch_error('invalid_input', 'missionBrief must be at most 2000 characters.');
  end if;
  select coalesce(display_name, 'Operator') into actor_label
  from public.user_profiles where id = actor;
  new_id := public.sena_new_dispatch_id();

  begin
    -- 1. Close the current order; it is kept as history and points at its
    --    replacement (foreign key checked at commit).
    update public.sena_dispatch_orders
    set status = 'reassigned',
        released_at = now_at,
        superseded_by = new_id,
        reassignment_reason = reason,
        updated_at = now_at,
        field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'id', old_order.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
            'at', now_at,
            'by', actor_label,
            'text', 'Reassigned from ' || old_order.unit_name || ' to ' || new_unit.name
              || ' under order ' || new_id || '. Reason: ' || reason,
            'stage', old_order.status
          ))
    where id = old_order.id
    returning * into closed_order;

    -- 2. Release the previous unit, if it is still held for this incident.
    update public.sena_response_units
    set status = 'available', assigned_incident_id = null, updated_at = now_at
    where id = old_order.unit_id and assigned_incident_id = report_row.id;

    -- 3. Create the replacement order and reserve the new unit.
    insert into public.sena_dispatch_orders (
      id, incident_id, unit_id, unit_name, status, priority, mission_brief,
      dispatched_at, updated_at, assigned_by_id, assigned_by, field_logs, outcome
    ) values (
      new_id, report_row.id, new_unit.id, new_unit.name, 'dispatched', old_order.priority, brief,
      now_at, now_at, actor, actor_label,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'id', new_id || '-log-1',
        'at', now_at,
        'by', actor_label,
        'text', 'Unit ' || new_unit.name || ' dispatched as replacement for ' || old_order.unit_name
          || ' (order ' || old_order.id || '). Reason: ' || reason,
        'stage', 'dispatched'
      )),
      null
    )
    returning * into new_order;

    update public.sena_response_units
    set status = 'deployed', assigned_incident_id = report_row.id, updated_at = now_at
    where id = new_unit.id;

    insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
    values (actor, 'sena_unit_reassigned', 'sena_dispatch_order', new_order.id,
      pg_catalog.jsonb_build_object(
        'incident_id', report_row.id,
        'previous_order_id', old_order.id,
        'previous_order_status', old_order.status,
        'from_unit_id', old_order.unit_id,
        'to_unit_id', new_unit.id,
        'reason', reason
      ));
  exception when unique_violation then
    return public.sena_dispatch_error('unit_unavailable',
      'The replacement unit was claimed by another active dispatch order.',
      pg_catalog.jsonb_build_object('unitId', new_unit.id, 'incidentId', report_row.id));
  end;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'order', pg_catalog.to_jsonb(new_order),
    'previousOrder', pg_catalog.to_jsonb(closed_order)
  );
end;
$$;

-- sena_append_field_log: latest definition from 20261220000100_sena_rpc_only_writes.sql; 'cancelled' is a closed order
create or replace function public.sena_append_field_log(
  p_incident_id text,
  p_text text,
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
  actor_label text;
  order_row public.sena_dispatch_orders%rowtype;
  entry jsonb;
  body text := pg_catalog.btrim(coalesce(p_text, ''));
  now_at timestamptz := pg_catalog.now();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to add field logs.');
  end if;
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' or length(body) = 0 or length(body) > 2000 then
    return public.sena_dispatch_error('invalid_input',
      'incidentId and text are required; text must be at most 2000 characters.');
  end if;

  perform 1 from public.sanket_reports where id = p_incident_id for update;

  select * into order_row
  from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled')
  for update;
  if not found then
    if exists (select 1 from public.sena_dispatch_orders where incident_id = p_incident_id and status = 'resolved') then
      return public.sena_dispatch_error('order_closed', 'The dispatch order for this incident is resolved; field logs are closed.',
        pg_catalog.jsonb_build_object('incidentId', p_incident_id));
    end if;
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch order.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if p_expected_order_id is not null and order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order',
      'The active dispatch order has changed. Reload before adding to it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;

  select coalesce(display_name, 'Operator') into actor_label from public.user_profiles where id = actor;
  entry := pg_catalog.jsonb_build_object(
    'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(order_row.field_logs, '[]'::jsonb)) + 1),
    'at', now_at,
    'by', actor_label,
    'text', body,
    'stage', order_row.status
  );

  update public.sena_dispatch_orders
  set field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(entry),
      updated_at = now_at
  where id = order_row.id;

  insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
  values (actor, 'sena_field_log_added', 'sena_dispatch_order', order_row.id,
    pg_catalog.jsonb_build_object('incident_id', p_incident_id, 'entry_id', entry ->> 'id'));

  return pg_catalog.jsonb_build_object('ok', true, 'entry', entry, 'orderId', order_row.id);
end;
$$;

-- sena_commit_assignment_core: latest definition from 20261220000200_autonomy_core.sql; 'cancelled' is a closed order
create or replace function public.sena_commit_assignment_core(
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
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled');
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
       where unit_id = p_unit_id and status not in ('resolved', 'reassigned', 'cancelled')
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

-- sena_resolve_dispatch_core: latest definition from 20261220000200_autonomy_core.sql; 'cancelled' is a closed order
create or replace function public.sena_resolve_dispatch_core(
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
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled')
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

-- sena_update_dispatch_stage_core: latest definition from 20261220000200_autonomy_core.sql; 'cancelled' is a closed order
create or replace function public.sena_update_dispatch_stage_core(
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
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled')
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

-- agent_check_guards: latest definition from 20261220000500_niriksha_consolidation.sql; 'cancelled' is a closed order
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

  elsif p_action_type in ('tatpar.review_incident_priority', 'raksha.review_response') then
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

-- agent_incident_context: latest definition from 20261220000500_niriksha_consolidation.sql; 'cancelled' is a closed order
create or replace function public.agent_incident_context(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object(
    'report', pg_catalog.jsonb_build_object(
      'id', r.id, 'category', r.category, 'urgency', r.urgency, 'status', r.status,
      'verificationStatus', r.verification_status, 'district', r.district, 'taluk', r.taluk,
      'locality', r.locality, 'latitude', r.latitude, 'longitude', r.longitude,
      'assistanceNeeds', pg_catalog.to_jsonb(r.assistance_needs), 'summary', r.summary,
      'simulationRunId', r.simulation_run_id, 'createdAt', r.created_at),
    'assessment', (select pg_catalog.jsonb_build_object('priority', a.suggested_priority, 'score', a.score,
        'confidence', a.confidence, 'algorithmVersion', a.algorithm_version, 'assessedAt', a.assessed_at)
      from public.medha_incident_analysis a where a.report_id = r.id),
    'priorityOverride', (select o.override_priority from public.medha_priority_overrides o
      where o.report_id = r.id order by o.created_at desc, o.id desc limit 1),
    'activeOrder', (select pg_catalog.jsonb_build_object('id', d.id, 'unitId', d.unit_id, 'unitName', d.unit_name,
        'status', d.status, 'priority', d.priority)
      from public.sena_dispatch_orders d where d.incident_id = r.id and d.status not in ('resolved', 'reassigned', 'cancelled') limit 1),
    'latestOrder', (select pg_catalog.jsonb_build_object('id', d.id, 'unitId', d.unit_id, 'unitName', d.unit_name,
        'status', d.status, 'outcome', d.outcome)
      from public.sena_dispatch_orders d where d.incident_id = r.id and d.status <> 'reassigned'
      order by d.dispatched_at desc limit 1),
    'incident', (select public.niriksha_incident_summary(m.incident_id) || pg_catalog.jsonb_build_object(
        'role', m.role, 'membershipId', m.id,
        'activeOrder', (select pg_catalog.jsonb_build_object('id', o.order_id, 'priority', o.order_priority,
          'status', o.order_status, 'unitName', o.unit_name)
          from public.niriksha_incident_active_order(m.incident_id) o))
      from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null))
  from public.sanket_reports r
  where r.id = p_report_id and r.origin_kind = 'user_submission'
$$;

-- niriksha_incident_active_order: latest definition from 20261220000500_niriksha_consolidation.sql; 'cancelled' is a closed order
create or replace function public.niriksha_incident_active_order(p_incident text)
returns table (order_id text, order_priority text, order_status text, unit_name text, linked_in_txid xid8)
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select d.id, l.order_priority, d.status, d.unit_name, l.linked_in_txid
  from public.niriksha_dispatch_links l
  join public.sena_dispatch_orders d on d.id = l.order_id
  where l.incident_id = p_incident and d.status not in ('resolved', 'reassigned', 'cancelled')
  order by d.dispatched_at desc
  limit 1
$$;

-- ops_situation_summary: latest definition from 20261225000100_situation_open_incidents.sql; 'cancelled' is a closed order
create or replace function public.ops_situation_summary(p_mode text default 'live_demo', p_replay_run_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  incidents jsonb;
  units jsonb;
  active_orders integer;
  decisions integer;
  misplaced jsonb;
  excluded jsonb;
  total integer;
  available integer;
  deployed integer;
  maintenance integer;
begin
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_mode);

  -- Open incidents by priority, classified by their primary report.
  with classified as (
    select i.id, coalesce(i.priority_snapshot, 'unassessed') as priority,
           public.ops_dataset_of(i.simulation_run_id, r.id, r.summary) as dataset, i.simulation_run_id
    from public.niriksha_incidents i
    join public.niriksha_incident_reports m on m.id = i.primary_membership_id
    join public.sanket_reports r on r.id = m.report_id
    where i.status = 'open'
      -- The incident is over once its primary report is resolved or closed (the same rule as
      -- niriksha_incident_accepts_reports and the Command Centre queue).
      and r.status not in ('resolved', 'closed')
  )
  select pg_catalog.jsonb_build_object(
      'open', count(*) filter (where v),
      'critical', count(*) filter (where v and priority = 'critical'),
      'high', count(*) filter (where v and priority = 'high'),
      'medium', count(*) filter (where v and priority = 'medium'),
      'low', count(*) filter (where v and priority = 'low'),
      'unassessed', count(*) filter (where v and priority = 'unassessed')),
    pg_catalog.jsonb_build_object(
      'testFixtures', count(*) filter (where not v and dataset = 'test_fixture'),
      'simulation', count(*) filter (where not v and dataset = 'simulation'),
      'live', count(*) filter (where not v and dataset = 'live'))
  into incidents, excluded
  from (select c.*, public.ops_dataset_visible(p_mode, c.dataset, c.simulation_run_id, p_replay_run_id) as v from classified c) x;

  -- Units and their orders, in the same dataset.
  with u as (
    select u.id, u.status, u.simulation_run_id
    from public.sena_response_units u
    where public.ops_dataset_visible(p_mode, public.ops_dataset_of(u.simulation_run_id, u.id, u.name),
      u.simulation_run_id, p_replay_run_id)
  ), o as (
    select o.unit_id from public.sena_dispatch_orders o
    join u on u.id = o.unit_id
    where o.status not in ('resolved', 'reassigned', 'cancelled')
  )
  select count(*), count(*) filter (where status = 'available'), count(*) filter (where status = 'deployed'),
         count(*) filter (where status = 'rest'),
         (select count(*) from o),
         coalesce((select pg_catalog.jsonb_agg(u2.id order by u2.id) from u u2
                   where u2.status <> 'deployed' and exists (select 1 from o where o.unit_id = u2.id)), '[]'::jsonb)
  into total, available, deployed, maintenance, active_orders, misplaced
  from u;

  units := pg_catalog.jsonb_build_object('total', total, 'available', available, 'deployed', deployed, 'maintenance', maintenance);

  select count(*) into decisions
  from public.agent_actions a
  left join public.sanket_reports r on r.id = a.target_id
  where a.status in ('awaiting_approval', 'escalated')
    and public.ops_dataset_visible(p_mode,
      public.ops_dataset_of(a.simulation_run_id, a.target_id, r.summary), a.simulation_run_id, p_replay_run_id);

  return pg_catalog.jsonb_build_object(
    'mode', p_mode,
    'replayRunId', p_replay_run_id,
    'computedAt', pg_catalog.now(),
    'incidents', incidents,
    'units', units,
    'activeOrders', active_orders,
    'pendingDecisions', decisions,
    'excluded', excluded,
    'invariant', pg_catalog.jsonb_build_object(
      'ok', total = available + deployed + maintenance and active_orders <= deployed
            and pg_catalog.jsonb_array_length(misplaced) = 0,
      'unitsBalance', total = available + deployed + maintenance,
      'ordersWithinDeployed', active_orders <= deployed,
      'unitsWithOrderNotDeployed', misplaced));
end;
$$;

-- ops_order_for_report: latest definition from 20261222000100_companion_contracts.sql; 'cancelled' is a closed order
create or replace function public.ops_order_for_report(p_report_id text) returns text
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select o.id from public.sena_dispatch_orders o
      where o.incident_id = p_report_id and o.status not in ('resolved', 'reassigned', 'cancelled')
      order by o.dispatched_at desc limit 1),
    (select a.order_id from public.niriksha_incident_reports m,
       lateral public.niriksha_incident_active_order(m.incident_id) a
      where m.report_id = p_report_id and m.ended_at is null limit 1))
$$;

-- ops_field_update_apply: latest definition from 20261222000100_companion_contracts.sql; 'cancelled' is a closed order
create or replace function public.ops_field_update_apply(
  p_actor uuid,
  p_actor_label text,
  p_is_admin boolean,
  p_idempotency_key text,
  p_incident_id text,
  p_expected_order_id text,
  p_status text,
  p_note text,
  p_rescued_count integer,
  p_supplies jsonb,
  p_expected_supplies_version integer,
  p_dataset_mode text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  v_status text := coalesce(p_status, case when p_supplies is not null then 'supplies' end);
  v_note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  supplies_row public.sena_unit_supplies%rowtype;
  updated_order jsonb;
  step jsonb;
  bad_key text;
  field_id bigint;
  now_at timestamptz := pg_catalog.now();
begin
  -- Validation: no locks, no writes.
  if v_status is null or v_status not in ('en_route', 'on_scene', 'rescued', 'blocked', 'supplies') then
    return public.sena_dispatch_error('invalid_input', 'status must be en_route, on_scene, rescued or blocked.');
  end if;
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' or coalesce(pg_catalog.btrim(p_expected_order_id), '') = '' then
    return public.sena_dispatch_error('invalid_input', 'incidentId and expectedOrderId are required.');
  end if;
  if v_note is not null and length(v_note) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'note must be at most 1000 characters.');
  end if;
  if v_status = 'blocked' and v_note is null then
    return public.sena_dispatch_error('invalid_input', 'Say what is blocking the team.');
  end if;
  if v_status = 'rescued' and (p_rescued_count is null or p_rescued_count < 0) then
    return public.sena_dispatch_error('invalid_input', 'rescuedCount must be a non-negative whole number.');
  end if;
  if p_supplies is not null then
    if pg_catalog.jsonb_typeof(p_supplies) <> 'object' then
      return public.sena_dispatch_error('invalid_input', 'supplies must be an object of item counts.');
    end if;
    select k into bad_key from pg_catalog.jsonb_each(p_supplies) as e(k, v)
    where not (k = any (public.ops_supply_items()))
       or pg_catalog.jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric < 0
       or (v #>> '{}')::numeric > 100000 or (v #>> '{}')::numeric <> floor((v #>> '{}')::numeric)
    limit 1;
    if bad_key is not null then
      return public.sena_dispatch_error('invalid_input',
        'Unknown supply item or invalid count: ' || bad_key || '. Counts are whole numbers from 0 to 100000.',
        pg_catalog.jsonb_build_object('allowed', pg_catalog.to_jsonb(public.ops_supply_items())));
    end if;
    if p_expected_supplies_version is null then
      return public.sena_dispatch_error('invalid_input', 'expectedSuppliesVersion is required with supplies.');
    end if;
  end if;

  -- Locks, in the same order as dispatch: report, order, unit, supplies.
  select * into report_row from public.sanket_reports where id = p_incident_id for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.');
  end if;
  if not public.ops_dataset_visible(p_dataset_mode,
      public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary),
      report_row.simulation_run_id, null) then
    return public.sena_dispatch_error('dataset_mismatch', 'This incident belongs to data this screen does not act on.');
  end if;
  if not p_is_admin and not public.ops_helper_assigned(p_actor, p_incident_id) then
    return public.sena_dispatch_error('not_assigned', 'You are not assigned to this incident.');
  end if;

  select * into order_row from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled')
  for update;
  if not found then
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch order.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order', 'The active dispatch order has changed. Reload before updating it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;
  perform 1 from public.sena_response_units where id = order_row.unit_id for update;

  if p_supplies is not null then
    insert into public.sena_unit_supplies (unit_id) values (order_row.unit_id) on conflict (unit_id) do nothing;
    select * into supplies_row from public.sena_unit_supplies where unit_id = order_row.unit_id for update;
    if supplies_row.version <> p_expected_supplies_version then
      return public.sena_dispatch_error('stale_supplies',
        'Supplies were updated by someone else. Check the current counts and try again.',
        pg_catalog.jsonb_build_object('currentVersion', supplies_row.version, 'items', supplies_row.items));
    end if;
    update public.sena_unit_supplies
    set items = items || p_supplies, version = version + 1, updated_at = now_at, updated_by = p_actor
    where unit_id = order_row.unit_id
    returning * into supplies_row;
  end if;

  -- Writes. A refusal from a core function undoes the supplies write too.
  if v_status in ('en_route', 'on_scene') then
    step := public.sena_update_dispatch_stage_core(p_actor, 'human', p_actor_label, p_incident_id, v_status,
      coalesce(v_note, case v_status when 'en_route' then 'Team on the way' else 'Team on scene' end), order_row.id);
  elsif v_status = 'rescued' then
    step := public.sena_resolve_dispatch_core(p_actor, 'human', p_actor_label, p_incident_id,
      coalesce(v_note, 'Rescue completed'), pg_catalog.jsonb_build_object('rescuedCount', p_rescued_count), order_row.id);
  elsif v_status = 'blocked' then
    update public.sena_dispatch_orders
    set updated_at = now_at,
        field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
          'at', now_at, 'by', p_actor_label, 'text', 'BLOCKED: ' || v_note, 'stage', order_row.status))
    where id = order_row.id;
    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (p_actor, 'human', p_actor_label, 'sena_field_blocked', 'sena_dispatch_order', order_row.id,
      pg_catalog.jsonb_build_object('incident_id', p_incident_id, 'note', v_note));
    step := pg_catalog.jsonb_build_object('ok', true);
  else
    step := pg_catalog.jsonb_build_object('ok', true);
  end if;
  if not coalesce((step ->> 'ok')::boolean, false) then
    raise exception using errcode = 'AB001', message = step::text;
  end if;

  if p_supplies is not null then
    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (p_actor, 'human', p_actor_label, 'sena_supplies_reported', 'sena_response_unit', order_row.unit_id,
      pg_catalog.jsonb_build_object('supplies', p_supplies, 'version', supplies_row.version));
  end if;

  insert into public.ops_field_reports (incident_id, order_id, unit_id, status, note, rescued_count, supplies,
    actor_id, actor_label, idempotency_key, simulation_run_id)
  values (p_incident_id, order_row.id, order_row.unit_id, v_status, v_note,
    case when v_status = 'rescued' then p_rescued_count end, p_supplies, p_actor, p_actor_label,
    p_idempotency_key, report_row.simulation_run_id)
  returning id into field_id;

  select pg_catalog.to_jsonb(o) into updated_order from public.sena_dispatch_orders o where o.id = order_row.id;
  return pg_catalog.jsonb_build_object('ok', true, 'fieldReportId', field_id, 'status', v_status,
    'order', updated_order,
    'unitStatus', (select u.status from public.sena_response_units u where u.id = order_row.unit_id),
    'supplies', case when p_supplies is null then null
      else pg_catalog.jsonb_build_object('items', supplies_row.items, 'version', supplies_row.version) end);
end;
$$;

-- companion_my_assignments: latest definition from 20261222000100_companion_contracts.sql; 'cancelled' is a closed order
create or replace function public.companion_my_assignments(p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  is_admin boolean;
begin
  if actor is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  is_admin := public.has_active_role('admin');

  return coalesce((
    with mine as (
      select distinct coalesce(o.incident_id, a.report_id) as order_report_id, a.report_id as assigned_report_id, o.id as order_id
      from public.sanket_report_assignments a
      left join public.sena_dispatch_orders o on o.id = public.ops_order_for_report(a.report_id)
      where a.helper_id = actor and a.ended_at is null
      union
      select o.incident_id, o.incident_id, o.id
      from public.sena_dispatch_orders o
      where is_admin and o.status not in ('resolved', 'reassigned', 'cancelled')
    )
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', r.id, 'assignedReportId', mine.assigned_report_id,
      'incidentId', (select m.incident_id from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null),
      'summary', r.summary, 'urgency', r.urgency, 'category', r.category, 'status', r.status,
      'verification', r.verification_status, 'locality', r.locality, 'taluk', r.taluk, 'district', r.district,
      'latitude', r.latitude, 'longitude', r.longitude, 'peopleTrapped', r.people_trapped_count,
      'peopleAffected', r.people_affected_count, 'simulated', r.simulation_run_id is not null,
      'order', case when o.id is null then null else pg_catalog.jsonb_build_object(
        'id', o.id, 'status', o.status, 'priority', o.priority, 'missionBrief', o.mission_brief,
        'dispatchedAt', o.dispatched_at, 'updatedAt', o.updated_at) end,
      'unit', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'personnel', u.personnel_count) end,
      'supplies', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'items', coalesce(s.items, '{}'::jsonb), 'version', coalesce(s.version, 0), 'updatedAt', s.updated_at) end,
      'field', case when o.id is null then null else public.ops_field_status_of(o.id) end)
      order by o.id is null, r.urgency desc, r.created_at)
    from mine
    join public.sanket_reports r on r.id = mine.order_report_id
    left join public.sena_dispatch_orders o on o.id = mine.order_id
    left join public.sena_response_units u on u.id = o.unit_id
    left join public.sena_unit_supplies s on s.unit_id = u.id
    where public.ops_dataset_visible(p_dataset_mode, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary),
      r.simulation_run_id, null)
  ), '[]'::jsonb);
end;
$$;

-- companion_open_incidents: latest definition from 20261223000100_companion_live_intake.sql; 'cancelled' is a closed order
create or replace function public.companion_open_incidents(p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);

  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', r.id, 'assignedReportId', null,
      'incidentId', (select m.incident_id from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null),
      'summary', r.summary, 'urgency', r.urgency, 'category', r.category, 'status', r.status,
      'verification', r.verification_status, 'locality', r.locality, 'taluk', r.taluk, 'district', r.district,
      'latitude', r.latitude, 'longitude', r.longitude, 'peopleTrapped', r.people_trapped_count,
      'peopleAffected', r.people_affected_count, 'simulated', r.simulation_run_id is not null,
      'order', pg_catalog.jsonb_build_object(
        'id', o.id, 'status', o.status, 'priority', o.priority, 'missionBrief', o.mission_brief,
        'dispatchedAt', o.dispatched_at, 'updatedAt', o.updated_at),
      'unit', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'personnel', u.personnel_count) end,
      'supplies', null,
      'field', public.ops_field_status_of(o.id))
      order by case o.priority when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, o.dispatched_at)
    from public.sena_dispatch_orders o
    join public.sanket_reports r on r.id = o.incident_id
    left join public.sena_response_units u on u.id = o.unit_id
    where o.status not in ('resolved', 'reassigned', 'cancelled')
      and r.status not in ('resolved', 'closed')
      and public.ops_report_claimed_by(r.id) is null
      and public.ops_dataset_visible(p_dataset_mode, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary),
        r.simulation_run_id, null)
  ), '[]'::jsonb);
end;
$$;

-- companion_claim_incident: latest definition from 20261223000100_companion_live_intake.sql; 'cancelled' is a closed order
create or replace function public.companion_claim_incident(
  p_idempotency_key text,
  p_report_id text,
  p_dataset_mode text default 'live_demo'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  request jsonb := pg_catalog.jsonb_build_object('reportId', p_report_id, 'mode', p_dataset_mode);
  prior jsonb;
  result jsonb;
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  order_id text;
  holder uuid;
  label text;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated', 'message', 'Sign in to claim an incident.');
  end if;
  if not public.has_active_role('helper') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'Only approved, active responders can claim incidents.');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'claim_incident', request);
  if prior is not null then
    return prior;
  end if;

  select * into report_row from public.sanket_reports where id = p_report_id;
  if not found or report_row.origin_kind <> 'user_submission' then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'incident_not_found', 'message', 'Incident not found.');
  elsif not public.ops_dataset_visible(p_dataset_mode,
      public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary), report_row.simulation_run_id, null) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
      'message', 'This incident belongs to a different dataset than this screen.');
  else
    order_id := public.ops_order_for_report(report_row.id);
    if order_id is not null then
      select * into order_row from public.sena_dispatch_orders where id = order_id for update;
    end if;
    if order_id is null or order_row.status in ('resolved', 'reassigned', 'cancelled') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'no_active_dispatch',
        'message', 'This incident has no approved dispatch yet. It can be claimed once a dispatch is approved.');
    elsif report_row.status in ('resolved', 'closed') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'order_closed', 'message', 'This incident is already closed.');
    else
      holder := public.ops_report_claimed_by(order_row.incident_id);
      if holder = actor then
        result := pg_catalog.jsonb_build_object('ok', true, 'reportId', order_row.incident_id, 'orderId', order_row.id,
          'alreadyYours', true);
      elsif holder is not null then
        result := pg_catalog.jsonb_build_object('ok', false, 'code', 'already_claimed',
          'message', 'Another responder has already claimed this incident.',
          'details', pg_catalog.jsonb_build_object('claimedBy',
            (select coalesce(display_name, 'Responder') from public.user_profiles where id = holder)));
      else
        select coalesce(display_name, 'Responder') into label from public.user_profiles where id = actor;
        update public.sanket_report_assignments set ended_at = pg_catalog.now()
        where report_id = order_row.incident_id and ended_at is null;
        insert into public.sanket_report_assignments (report_id, helper_id, assigned_by, note, helper_name_snapshot)
        values (order_row.incident_id, actor, actor, 'Claimed from the ABHEDYA Companion', label);
        insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
        values (actor, 'report_claimed', 'sanket_report', order_row.incident_id,
          pg_catalog.jsonb_build_object('helper_id', actor, 'order_id', order_row.id, 'via', 'companion'));
        result := pg_catalog.jsonb_build_object('ok', true, 'reportId', order_row.incident_id, 'orderId', order_row.id,
          'alreadyYours', false, 'claimedAt', pg_catalog.now());
      end if;
    end if;
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'claim_incident', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

create or replace function public.agent_on_dispatch_order() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  sim uuid;
  event_type text;
begin
  select simulation_run_id into sim from public.sanket_reports where id = new.incident_id;
  if tg_op = 'INSERT' then
    event_type := 'dispatch.committed';
  elsif new.status is distinct from old.status then
    event_type := case new.status
      when 'resolved' then 'dispatch.resolved'
      when 'reassigned' then 'dispatch.reassigned'
      when 'cancelled' then 'dispatch.cancelled'
      else 'dispatch.stage_changed' end;
  else
    return null;
  end if;
  perform public.agent_emit_event(event_type, 'incident', new.incident_id,
    pg_catalog.jsonb_build_object('orderId', new.id, 'incidentId', new.incident_id, 'unitId', new.unit_id,
      'unitName', new.unit_name, 'status', new.status, 'priority', new.priority),
    new.incident_id, sim, event_type || ':' || new.id || ':' || new.status || ':' || new.updated_at::text);
  return null;
end;
$$;

create or replace function public.citizen_notify_from_order() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  agency text;
  recipient text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return null;
  end if;
  select coalesce(u.agency, 'A response team') into agency from public.sena_response_units u where u.id = new.unit_id;
  agency := coalesce(agency, 'A response team');
  for recipient in select public.citizen_order_recipients(new.incident_id) loop
    if tg_op = 'INSERT' and new.status in ('pending_dispatch', 'dispatched') then
      perform public.citizen_notify(recipient, 'team_assigned', 'Rescue team assigned',
        agency || ' has been assigned to the emergency in your report ' || recipient || '.', 'assigned:' || new.id);
    elsif new.status = 'en_route' then
      perform public.citizen_notify(recipient, 'team_on_the_way', 'Team on the way',
        'The team (' || agency || ') is on the way to the location in your report ' || recipient || '.', 'en_route:' || new.id);
    elsif new.status in ('on_scene', 'operation_underway') then
      perform public.citizen_notify(recipient, 'responder_update', 'Team has arrived',
        'The team (' || agency || ') has reached the location in your report ' || recipient || '.', 'on_scene:' || new.id);
    elsif new.status = 'cancelled' then
      -- The reason is internal; the citizen is told what it means for them.
      perform public.citizen_notify(recipient, 'responder_update', 'Team stood down',
        'The team (' || agency || ') assigned to your report ' || recipient || ' has been stood down. Responders are arranging the next step. If anyone is in danger, call 112.',
        'cancelled:' || new.id);
    elsif new.status = 'resolved' then
      perform public.citizen_notify(recipient, 'incident_resolved', 'Response completed',
        'The response for your report ' || recipient || ' has been completed. If you still need help, send a new report or call 112.',
        'resolved:' || recipient);
    end if;
  end loop;
  return null;
end;
$$;

insert into public.agent_routes (event_type, agent) values ('dispatch.cancelled', 'SANDESH');

create function public.sena_cancel_dispatch_core(
  p_actor uuid, p_actor_label text, p_incident_id text, p_expected_order_id text, p_reason text
) returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  cancelled_order public.sena_dispatch_orders%rowtype;
  now_at timestamptz := pg_catalog.now();
begin
  if length(reason) < 10 or length(reason) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'Give the reason for cancelling (10 to 1000 characters).');
  end if;
  select * into report_row from public.sanket_reports where id = p_incident_id and origin_kind = 'user_submission' for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.', pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  select * into order_row from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned', 'cancelled') for update;
  if not found then
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch to cancel.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if p_expected_order_id is null or order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order', 'The active dispatch order has changed. Reload before cancelling it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;
  perform 1 from public.sena_response_units where id = order_row.unit_id for update;

  update public.sena_dispatch_orders
  set status = 'cancelled', updated_at = now_at, released_at = now_at, cancelled_at = now_at,
      cancelled_by = p_actor, cancelled_by_label = p_actor_label, cancellation_reason = reason,
      field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
        'at', now_at, 'by', p_actor_label, 'text', 'Dispatch cancelled: ' || reason, 'stage', 'cancelled'))
  where id = order_row.id
  returning * into cancelled_order;
  update public.sena_response_units
  set status = 'available', assigned_incident_id = null, updated_at = now_at
  where id = order_row.unit_id and assigned_incident_id = report_row.id;

  -- The report waits for a new decision; the responder's assignment ends.
  update public.sanket_report_assignments set ended_at = now_at where report_id = report_row.id and ended_at is null;
  if report_row.status in ('assigned', 'in_progress') then
    update public.sanket_reports set status = 'under_review' where id = report_row.id;
    insert into public.sanket_report_status_history (report_id, from_status, to_status, actor_id, actor_label_snapshot, note)
    values (report_row.id, report_row.status, 'under_review', p_actor, p_actor_label,
      'The assigned team was stood down; the response team is arranging the next step.');
  end if;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, 'human', p_actor_label, 'sena_dispatch_cancelled', 'sena_dispatch_order', order_row.id,
    pg_catalog.jsonb_build_object('incident_id', report_row.id, 'unit_id', order_row.unit_id,
      'previous_order_status', order_row.status, 'previous_report_status', report_row.status, 'reason', reason));
  return pg_catalog.jsonb_build_object('ok', true, 'order', pg_catalog.to_jsonb(cancelled_order),
    'unitId', order_row.unit_id, 'incidentStatus',
    case when report_row.status in ('assigned', 'in_progress') then 'under_review' else report_row.status::text end);
end;
$$;

-- Idempotent, dataset-checked cancellation for active helpers and admins.
create function public.ops_cancel_dispatch(
  p_idempotency_key text, p_incident_id text, p_expected_order_id text, p_reason text, p_dataset_mode text default 'live_demo'
) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  label text;
  request jsonb := pg_catalog.jsonb_build_object('incidentId', p_incident_id, 'expectedOrderId', p_expected_order_id,
    'reason', pg_catalog.btrim(coalesce(p_reason, '')), 'mode', p_dataset_mode);
  prior jsonb;
  result jsonb;
  report_row public.sanket_reports%rowtype;
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden', 'Approved, active helper or admin access is required to cancel a dispatch.');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'cancel_dispatch', request);
  if prior is not null then
    return prior;
  end if;
  select * into report_row from public.sanket_reports where id = p_incident_id;
  if report_row.id is not null and not public.ops_dataset_visible(p_dataset_mode,
       public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary), report_row.simulation_run_id, null) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
      'message', 'This incident belongs to a different dataset than this screen.');
  else
    select coalesce(display_name, 'Responder') into label from public.user_profiles where id = actor;
    result := public.sena_cancel_dispatch_core(actor, label, p_incident_id, p_expected_order_id, p_reason);
  end if;
  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'cancel_dispatch', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false, 'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

alter function public.sena_cancel_dispatch_core(uuid, text, text, text, text) owner to postgres;
alter function public.ops_cancel_dispatch(text, text, text, text, text) owner to postgres;
revoke all on function public.sena_cancel_dispatch_core(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.ops_cancel_dispatch(text, text, text, text, text) from public, anon;
grant execute on function public.ops_cancel_dispatch(text, text, text, text, text) to authenticated;

commit;

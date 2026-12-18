begin;

-- ============================================================================
-- SENA dispatch integrity (Phase 1A)
--
-- * One ACTIVE dispatch order per incident and per response unit, enforced by
--   partial unique indexes. Finished orders ('resolved', 'reassigned') stay as
--   history, so an incident can accumulate several orders over time.
-- * sena_commit_assignment: validates, locks and dispatches atomically.
-- * sena_reassign_unit: swaps the unit on an active order with an explicit,
--   recorded human approval, preserving the superseded order.
-- * Client roles can no longer insert dispatch orders directly; the RPCs
--   above are the only creation path.
--
-- This migration changes no existing rows. If existing data already breaks a
-- new one-active-order invariant, index creation fails and the whole
-- migration rolls back; run the preflight queries in
-- supabase/SENA_DISPATCH.md first.
-- ============================================================================

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.sena_dispatch_orders'::regclass
      and conname = 'sena_dispatch_orders_status_check'
  ) then
    raise exception 'Expected constraint sena_dispatch_orders_status_check was not found; review the live schema before applying';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.sena_dispatch_orders'::regclass
      and conname = 'sena_dispatch_orders_incident_id_key'
  ) then
    raise exception 'Expected constraint sena_dispatch_orders_incident_id_key was not found; review the live schema before applying';
  end if;
end;
$$;

alter table public.sena_dispatch_orders
  add column released_at timestamptz,
  add column superseded_by text,
  add column reassignment_reason text;

-- Deferred so a reassignment can point the old order at its replacement
-- before the replacement row is inserted (checked at commit).
alter table public.sena_dispatch_orders
  add constraint sena_dispatch_orders_superseded_by_fkey
    foreign key (superseded_by) references public.sena_dispatch_orders(id)
    on delete restrict deferrable initially deferred;

alter table public.sena_dispatch_orders
  drop constraint sena_dispatch_orders_status_check,
  add constraint sena_dispatch_orders_status_check check (status in (
    'pending_dispatch', 'dispatched', 'en_route', 'on_scene', 'operation_underway',
    'resolved', 'reassigned'
  )),
  add constraint sena_dispatch_orders_reassignment_consistency check (
    (status = 'reassigned' and superseded_by is not null and released_at is not null
      and length(pg_catalog.btrim(coalesce(reassignment_reason, ''))) >= 10)
    or (status <> 'reassigned' and superseded_by is null)
  );

-- Replace "one order per incident, ever" with "one ACTIVE order per incident".
alter table public.sena_dispatch_orders
  drop constraint sena_dispatch_orders_incident_id_key;

create unique index sena_dispatch_one_active_order_per_incident
  on public.sena_dispatch_orders (incident_id)
  where status not in ('resolved', 'reassigned');

create unique index sena_dispatch_one_active_order_per_unit
  on public.sena_dispatch_orders (unit_id)
  where status not in ('resolved', 'reassigned');

create index sena_dispatch_orders_incident_history_idx
  on public.sena_dispatch_orders (incident_id, dispatched_at desc);

comment on index public.sena_dispatch_one_active_order_per_unit is
  'A response unit can serve at most one active dispatch order at a time.';
comment on column public.sena_dispatch_orders.superseded_by is
  'For status reassigned: the dispatch order that replaced this one.';

-- Dispatch orders are created only through the RPCs below. The existing
-- select/update grants are unchanged (stage updates and field logs).
revoke insert on public.sena_dispatch_orders from authenticated;

-- ----------------------------------------------------------------------------
-- Shared helpers
-- ----------------------------------------------------------------------------
create function public.sena_dispatch_error(p_code text, p_message text, p_details jsonb default '{}'::jsonb)
returns jsonb
language sql
immutable
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('ok', false, 'code', p_code, 'message', p_message, 'details', p_details);
$$;

create function public.sena_new_dispatch_id()
returns text
language sql
volatile
set search_path = pg_catalog, public, pg_temp
as $$
  select 'DSP-' || pg_catalog.upper(pg_catalog.substr(
    pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 12));
$$;

-- ----------------------------------------------------------------------------
-- sena_commit_assignment
-- ----------------------------------------------------------------------------
create function public.sena_commit_assignment(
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
  actor_label text;
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  existing_order public.sena_dispatch_orders%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  brief text := pg_catalog.btrim(coalesce(p_mission_brief, ''));
  dispatch_id text;
  now_at timestamptz := pg_catalog.now();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to dispatch units.');
  end if;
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
  if unit_row.status <> 'available' or unit_row.assigned_incident_id is not null
     or exists (
       select 1 from public.sena_dispatch_orders
       where unit_id = p_unit_id and status not in ('resolved', 'reassigned')
     ) then
    return public.sena_dispatch_error('unit_unavailable', 'Response unit is not available.',
      pg_catalog.jsonb_build_object('unitId', unit_row.id, 'unitStatus', unit_row.status,
        'assignedIncidentId', unit_row.assigned_incident_id));
  end if;

  select coalesce(display_name, 'Operator') into actor_label
  from public.user_profiles where id = actor;
  dispatch_id := public.sena_new_dispatch_id();

  -- All writes happen in this block. Any error rolls every one of them back.
  -- A unique violation means a concurrent claim won the race after our checks.
  begin
    insert into public.sena_dispatch_orders (
      id, incident_id, unit_id, unit_name, status, priority, mission_brief,
      dispatched_at, updated_at, assigned_by_id, assigned_by, field_logs, outcome
    ) values (
      dispatch_id, report_row.id, unit_row.id, unit_row.name, 'dispatched', p_priority, brief,
      now_at, now_at, actor, actor_label,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'id', dispatch_id || '-log-1',
        'at', now_at,
        'by', actor_label,
        'text', 'Unit ' || unit_row.name || ' dispatched with order: "' || brief || '"',
        'stage', 'dispatched'
      )),
      null
    )
    returning * into order_row;

    update public.sena_response_units
    set status = 'deployed', assigned_incident_id = report_row.id, updated_at = now_at
    where id = unit_row.id;

    insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
    values (actor, 'sena_unit_dispatched', 'sena_dispatch_order', order_row.id,
      pg_catalog.jsonb_build_object(
        'incident_id', report_row.id,
        'unit_id', unit_row.id,
        'priority', p_priority,
        'unit_status', pg_catalog.jsonb_build_object('from', unit_row.status, 'to', 'deployed')
      ));
  exception when unique_violation then
    return public.sena_dispatch_error('unit_unavailable',
      'The response unit or incident was claimed by another active dispatch order.',
      pg_catalog.jsonb_build_object('unitId', unit_row.id, 'incidentId', report_row.id));
  end;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'order', pg_catalog.to_jsonb(order_row),
    'incidentStatus', report_row.status
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- sena_reassign_unit
-- ----------------------------------------------------------------------------
create function public.sena_reassign_unit(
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
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned')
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
       where unit_id = p_new_unit_id and status not in ('resolved', 'reassigned')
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

alter function public.sena_dispatch_error(text, text, jsonb) owner to postgres;
alter function public.sena_new_dispatch_id() owner to postgres;
alter function public.sena_commit_assignment(text, text, text, text) owner to postgres;
alter function public.sena_reassign_unit(text, text, text, text, text) owner to postgres;

revoke all on function public.sena_dispatch_error(text, text, jsonb) from public, anon, authenticated;
revoke all on function public.sena_new_dispatch_id() from public, anon, authenticated;
revoke all on function public.sena_commit_assignment(text, text, text, text) from public, anon;
revoke all on function public.sena_reassign_unit(text, text, text, text, text) from public, anon;
grant execute on function public.sena_commit_assignment(text, text, text, text) to authenticated;
grant execute on function public.sena_reassign_unit(text, text, text, text, text) to authenticated;

commit;

begin;

-- ============================================================================
-- SENA <-> SANKET lifecycle sync
--
-- A SENA dispatch is the operational commitment to help, so the citizen's
-- SANKET report now moves with it, inside the same transaction:
--   * sena_commit_assignment advances the report to 'in_progress';
--   * sena_resolve_dispatch (new) resolves the order, releases the unit and
--     advances the report to 'resolved'.
-- Reports move along the existing SANKET path one step at a time
-- (submitted > incoming > under_review > assigned > in_progress > resolved);
-- every step is written to sanket_report_status_history, and each advance to
-- audit_records. If the report has no current assignment when it reaches
-- 'assigned', the SENA dispatcher becomes its assignee.
--
-- No existing rows are changed by this migration.
-- ============================================================================

create function public.sena_advance_sanket_report(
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
    if path[step] = 'assigned' and not exists (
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
-- sena_commit_assignment: unchanged contract, now also advances the report.
-- ----------------------------------------------------------------------------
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
  actor_label text;
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  existing_order public.sena_dispatch_orders%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  report_change jsonb;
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

    report_change := public.sena_advance_sanket_report(
      report_row.id, 'in_progress', actor, actor_label,
      'SENA order ' || dispatch_id || ': ' || unit_row.name || ' dispatched');

    insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
    values (actor, 'sena_unit_dispatched', 'sena_dispatch_order', order_row.id,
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

-- ----------------------------------------------------------------------------
-- sena_resolve_dispatch
-- ----------------------------------------------------------------------------
create function public.sena_resolve_dispatch(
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
  actor_label text;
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
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to resolve dispatches.');
  end if;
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
  select coalesce(display_name, 'Operator') into actor_label
  from public.user_profiles where id = actor;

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
            'by', actor_label,
            'text', coalesce(note, 'Mission resolved'),
            'stage', 'resolved'
          ))
    where id = order_row.id
    returning * into resolved_order;

    update public.sena_response_units
    set status = 'available', assigned_incident_id = null, updated_at = now_at
    where id = order_row.unit_id and assigned_incident_id = report_row.id;

    report_change := public.sena_advance_sanket_report(
      report_row.id, 'resolved', actor, actor_label,
      coalesce(note, 'SENA order ' || order_row.id || ' resolved'));

    insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
    values (actor, 'sena_dispatch_resolved', 'sena_dispatch_order', order_row.id,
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

alter function public.sena_advance_sanket_report(text, public.sanket_status, uuid, text, text) owner to postgres;
alter function public.sena_commit_assignment(text, text, text, text) owner to postgres;
alter function public.sena_resolve_dispatch(text, text, jsonb, text) owner to postgres;

revoke all on function public.sena_advance_sanket_report(text, public.sanket_status, uuid, text, text)
  from public, anon, authenticated;
revoke all on function public.sena_resolve_dispatch(text, text, jsonb, text) from public, anon;
grant execute on function public.sena_resolve_dispatch(text, text, jsonb, text) to authenticated;
-- sena_commit_assignment keeps the grants from 20261218000100 (create or replace preserves them).

commit;

begin;

-- ============================================================================
-- SENA: every state change goes through a transactional, audited RPC.
--
-- Before this migration, active helpers could UPDATE sena_response_units and
-- sena_dispatch_orders directly (RLS policies sena_units_helper_write and
-- sena_dispatches_helper_update), bypassing the dispatch RPCs. The two remaining
-- direct writers, stage changes and field logs in api/sena, move to:
--   * sena_update_dispatch_stage
--   * sena_append_field_log
-- Then UPDATE is revoked from authenticated and the write policies are dropped.
-- SELECT access is unchanged. No existing rows are changed.
-- ============================================================================

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public'
                 and tablename = 'sena_response_units' and policyname = 'sena_units_helper_write')
     or not exists (select 1 from pg_policies where schemaname = 'public'
                 and tablename = 'sena_dispatch_orders' and policyname = 'sena_dispatches_helper_update') then
    raise exception 'Expected SENA write policies are missing; inspect the schema before applying this migration';
  end if;
end;
$$;

create function public.sena_update_dispatch_stage(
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
  actor_label text;
  order_row public.sena_dispatch_orders%rowtype;
  updated_row public.sena_dispatch_orders%rowtype;
  note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  now_at timestamptz := pg_catalog.now();
begin
  if actor is null then
    return public.sena_dispatch_error('not_authenticated', 'Authentication is required.');
  end if;
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return public.sena_dispatch_error('forbidden',
      'Approved, active helper or admin access is required to change dispatch stages.');
  end if;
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

  -- Lock order: incident first, then its order (same as the other SENA RPCs).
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

  select coalesce(display_name, 'Operator') into actor_label from public.user_profiles where id = actor;

  update public.sena_dispatch_orders
  set status = p_stage,
      updated_at = now_at,
      field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
          'at', now_at,
          'by', actor_label,
          'text', coalesce(note, 'Stage transitioned to ' || p_stage),
          'stage', p_stage
        ))
  where id = order_row.id
  returning * into updated_row;

  insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
  values (actor, 'sena_dispatch_stage_changed', 'sena_dispatch_order', order_row.id,
    pg_catalog.jsonb_build_object('incident_id', p_incident_id, 'from', order_row.status, 'to', p_stage));

  return pg_catalog.jsonb_build_object('ok', true, 'order', pg_catalog.to_jsonb(updated_row));
end;
$$;

create function public.sena_append_field_log(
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
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned')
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

alter function public.sena_update_dispatch_stage(text, text, text, text) owner to postgres;
alter function public.sena_append_field_log(text, text, text) owner to postgres;
revoke all on function public.sena_update_dispatch_stage(text, text, text, text) from public, anon;
revoke all on function public.sena_append_field_log(text, text, text) from public, anon;
grant execute on function public.sena_update_dispatch_stage(text, text, text, text) to authenticated;
grant execute on function public.sena_append_field_log(text, text, text) to authenticated;

-- Close the direct-write paths. SELECT and its policies stay.
revoke update on public.sena_response_units from authenticated;
revoke update on public.sena_dispatch_orders from authenticated;
drop policy sena_units_helper_write on public.sena_response_units;
drop policy sena_dispatches_helper_update on public.sena_dispatch_orders;
drop policy if exists sena_dispatches_helper_insert on public.sena_dispatch_orders;

commit;

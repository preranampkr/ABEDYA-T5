-- Report dismissal: an administrator can close a citizen report that needs no
-- response (a duplicate, a false or test report, help no longer needed), with a
-- recorded category and reason, without inventing an assignment or a rescue.
--
-- 1. sanket_report_dismissals: one row per dismissed report (category, internal
--    reason, who and when). Helpers and admins can read it; nobody writes it
--    directly.
-- 2. ops_dismiss_report: admin only, idempotent (ops_mutation_receipts), dataset
--    checked. It accepts a report that is submitted, incoming or under review and
--    has no active dispatch. It closes the report with a status-history note the
--    reporter can see (the category only, never the internal reason), cancels the
--    agent proposals still waiting on the report or its incident, and closes the
--    NIRIKSHA incident when the report was its only report. A primary report that
--    still has linked reports is refused: replace the primary first.
-- 3. ops_reports_without_incident: open citizen reports NIRIKSHA has not placed in
--    an incident, per dataset mode, so the Command Centre can act on them.
-- 4. companion_my_reports also returns the dismissal category, so the reporter's
--    tracker says "closed without a dispatch" instead of showing a completed rescue.
--
-- Forward-only. No existing record is changed and no RLS policy is altered.
begin;

-- ---------------------------------------------------------------------------
-- 1. Dismissal records
-- ---------------------------------------------------------------------------

create table public.sanket_report_dismissals (
  report_id text primary key references public.sanket_reports(id) on delete restrict,
  category text not null check (category in
    ('duplicate', 'false_report', 'test_record', 'no_help_needed', 'out_of_area', 'other')),
  reason text not null check (length(pg_catalog.btrim(reason)) between 5 and 1000),
  previous_status public.sanket_status not null,
  incident_id text,
  incident_closed boolean not null default false,
  cancelled_action_ids uuid[] not null default '{}',
  dismissed_by uuid not null references public.user_profiles(id) on delete restrict,
  dismissed_by_label text not null,
  dismissed_at timestamptz not null default pg_catalog.now()
);
alter table public.sanket_report_dismissals enable row level security;
create policy sanket_report_dismissals_staff_read on public.sanket_report_dismissals
  for select to authenticated using (public.has_active_role('helper') or public.has_active_role('admin'));
revoke all on public.sanket_report_dismissals from public, anon, authenticated;
grant select on public.sanket_report_dismissals to authenticated;

alter table public.ops_mutation_receipts drop constraint ops_mutation_receipts_operation_check;
alter table public.ops_mutation_receipts add constraint ops_mutation_receipts_operation_check
  check (operation in ('decide_action', 'dispatch', 'submit_report', 'field_update', 'claim_incident', 'dismiss_report'));

-- What the reporter is told for each category (shown in their status history).
create function public.ops_dismissal_label(p_category text) returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case p_category
    when 'duplicate' then 'another report already covers the same emergency'
    when 'false_report' then 'the report could not be confirmed as a real emergency'
    when 'test_record' then 'it was a test report'
    when 'no_help_needed' then 'help is no longer needed'
    when 'out_of_area' then 'it is outside the area this service covers'
    else 'the response team closed it'
  end
$$;

-- ---------------------------------------------------------------------------
-- 2. ops_dismiss_report
-- ---------------------------------------------------------------------------

create function public.ops_dismiss_report(
  p_idempotency_key text,
  p_report_id text,
  p_category text,
  p_reason text,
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
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  request jsonb;
  prior jsonb;
  result jsonb;
  report_row public.sanket_reports%rowtype;
  membership public.niriksha_incident_reports%rowtype;
  other_members integer := 0;
  label text;
  incident_closed boolean := false;
  cancelled uuid[] := '{}';
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated', 'message', 'Sign in first.');
  end if;
  if not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'Only an administrator can dismiss a report.');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  -- Invalid input is answered before the receipt lookup and stores no receipt, so the
  -- corrected request can be sent again.
  if p_category is null or p_category not in
       ('duplicate', 'false_report', 'test_record', 'no_help_needed', 'out_of_area', 'other') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'Choose why the report is dismissed.');
  end if;
  if length(reason) < 5 or length(reason) > 1000 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'Enter a reason of 5 to 1000 characters.');
  end if;

  request := pg_catalog.jsonb_build_object('reportId', p_report_id, 'category', p_category, 'reason', reason,
    'mode', p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'dismiss_report', request);
  if prior is not null then
    return prior;
  end if;

  select * into report_row from public.sanket_reports where id = p_report_id for update;
  if not found or report_row.origin_kind <> 'user_submission' then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'report_not_found', 'message', 'Report not found.');
  elsif not public.ops_dataset_visible(p_dataset_mode,
      public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary), report_row.simulation_run_id, null) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
      'message', 'This report belongs to a different dataset than this screen.');
  elsif exists (select 1 from public.sanket_report_dismissals where report_id = report_row.id) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'already_dismissed', 'message', 'This report was already dismissed.');
  elsif report_row.status in ('resolved', 'closed') then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'already_closed', 'message', 'This report is already closed.');
  elsif report_row.status in ('assigned', 'in_progress') or public.ops_order_for_report(report_row.id) is not null then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'has_active_dispatch',
      'message', 'A team is assigned to this report. Resolve or reassign the dispatch instead.');
  elsif report_row.status not in ('submitted', 'incoming', 'under_review') then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_state', 'message', 'This report cannot be dismissed.');
  else
    select * into membership from public.niriksha_incident_reports where report_id = report_row.id and ended_at is null;
    if found then
      perform 1 from public.niriksha_incidents where id = membership.incident_id for update;
      select count(*) into other_members from public.niriksha_incident_reports
      where incident_id = membership.incident_id and ended_at is null and id <> membership.id;
    end if;

    if membership.id is not null and membership.role = 'primary' and other_members > 0 then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'primary_has_linked_reports',
        'message', 'Other reports are linked to this one. Make one of them primary first, then dismiss this report.');
    else
      select coalesce(display_name, 'Administrator') into label from public.user_profiles where id = actor;

      -- The only report of its incident: the incident closes with it (before the report,
      -- so NIRIKSHA does not also ask for a primary review of a closed incident).
      if membership.id is not null and membership.role = 'primary' then
        incident_closed := coalesce((public.niriksha_close_incident_core(actor, 'human', label, membership.incident_id,
          'only report dismissed (' || p_category || '): ' || reason) ->> 'ok')::boolean, false);
      end if;

      update public.sanket_reports set status = 'closed' where id = report_row.id;
      update public.sanket_report_assignments set ended_at = pg_catalog.now()
      where report_id = report_row.id and ended_at is null;
      insert into public.sanket_report_status_history
        (report_id, from_status, to_status, actor_id, actor_label_snapshot, note)
      values (report_row.id, report_row.status, 'closed', actor, label,
        'Closed without a dispatch: ' || public.ops_dismissal_label(p_category) || '.');

      if membership.id is not null and membership.role <> 'primary' then
        perform public.niriksha_mark_priority_dirty(membership.incident_id);
      end if;

      -- Proposals still waiting on this report (or on its incident, when that closed).
      with stopped as (
        update public.agent_actions
        set status = 'cancelled', decided_by = actor, decided_at = pg_catalog.now(),
            decision_reason = 'Report ' || report_row.id || ' dismissed: ' || reason, updated_at = pg_catalog.now()
        where status in ('awaiting_approval', 'escalated')
          and (target_id = report_row.id or (incident_closed and target_id = membership.incident_id))
        returning id
      )
      select coalesce(pg_catalog.array_agg(id), '{}') into cancelled from stopped;

      insert into public.sanket_report_dismissals
        (report_id, category, reason, previous_status, incident_id, incident_closed, cancelled_action_ids,
         dismissed_by, dismissed_by_label)
      values (report_row.id, p_category, reason, report_row.status, membership.incident_id, incident_closed, cancelled,
        actor, label);
      insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
      values (actor, 'report_dismissed', 'sanket_report', report_row.id,
        pg_catalog.jsonb_build_object('from', report_row.status, 'to', 'closed', 'category', p_category,
          'reason', reason, 'incident_id', membership.incident_id, 'incident_closed', incident_closed,
          'cancelled_action_ids', pg_catalog.to_jsonb(cancelled)));

      result := pg_catalog.jsonb_build_object('ok', true, 'reportId', report_row.id, 'status', 'closed',
        'category', p_category, 'incidentId', membership.incident_id, 'incidentClosed', incident_closed,
        'cancelledActions', pg_catalog.cardinality(cancelled));
    end if;
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'dismiss_report', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Open reports that are in no incident
-- ---------------------------------------------------------------------------

create function public.ops_reports_without_incident(p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', r.id, 'summary', r.summary, 'category', r.category, 'urgency', r.urgency, 'status', r.status,
      'verification', r.verification_status, 'locality', r.locality, 'district', r.district,
      'createdAt', r.created_at, 'dataset', d.dataset,
      'unverifiedIdentity', coalesce(u.is_anonymous, false)) order by r.created_at desc)
    from public.sanket_reports r
    cross join lateral (select public.ops_dataset_of(r.simulation_run_id, r.id, r.summary) as dataset) d
    left join auth.users u on u.id = r.owner_id
    where r.origin_kind = 'user_submission'
      and r.status in ('submitted', 'incoming', 'under_review')
      and not exists (select 1 from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null)
      and public.ops_dataset_visible(p_dataset_mode, d.dataset, r.simulation_run_id, null)
  ), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. The reporter's view also carries the dismissal category
-- ---------------------------------------------------------------------------

create or replace function public.companion_my_reports()
returns jsonb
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
      'id', r.id, 'summary', r.summary, 'urgency', r.urgency, 'category', r.category, 'status', r.status,
      'verification', r.verification_status, 'createdAt', r.created_at, 'updatedAt', r.updated_at,
      'locality', r.locality, 'district', r.district,
      'incidentId', m.incident_id,
      'reportsInIncident', (select count(*) from public.niriksha_incident_reports x
                              where x.incident_id = m.incident_id and x.ended_at is null),
      'history', (select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                      'status', h.to_status, 'at', h.created_at) order by h.created_at), '[]'::jsonb)
                  from public.sanket_report_status_history h where h.report_id = r.id),
      'response', (select pg_catalog.jsonb_build_object('stage', o.status, 'agency', u.agency, 'updatedAt', o.updated_at,
                      'field', (select f - 'note' - 'by' from public.ops_field_status_of(o.id) f))
                   from public.sena_dispatch_orders o
                   join public.sena_response_units u on u.id = o.unit_id
                   where o.id = coalesce(public.ops_order_for_report(r.id),
                     (select o2.id from public.sena_dispatch_orders o2 where o2.incident_id = r.id
                        and o2.status = 'resolved' order by o2.updated_at desc limit 1))),
      'dismissal', (select pg_catalog.jsonb_build_object('category', d.category,
                       'message', public.ops_dismissal_label(d.category), 'at', d.dismissed_at)
                    from public.sanket_report_dismissals d where d.report_id = r.id))
      order by r.created_at desc)
    from (select * from public.sanket_reports
          where owner_id = auth.uid() and origin_kind = 'user_submission'
          order by created_at desc limit 20) r
    left join public.niriksha_incident_reports m on m.report_id = r.id and m.ended_at is null
  ), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------
-- Ownership and grants
-- ---------------------------------------------------------------------------

alter table public.sanket_report_dismissals owner to postgres;
alter function public.ops_dismissal_label(text) owner to postgres;
alter function public.ops_dismiss_report(text, text, text, text, text) owner to postgres;
alter function public.ops_reports_without_incident(text) owner to postgres;
alter function public.companion_my_reports() owner to postgres;

revoke all on function public.ops_dismissal_label(text) from public, anon, authenticated;
revoke all on function public.ops_dismiss_report(text, text, text, text, text) from public, anon;
revoke all on function public.ops_reports_without_incident(text) from public, anon;
revoke all on function public.companion_my_reports() from public, anon;
grant execute on function public.ops_dismiss_report(text, text, text, text, text) to authenticated;
grant execute on function public.ops_reports_without_incident(text) to authenticated;
grant execute on function public.companion_my_reports() to authenticated;

commit;

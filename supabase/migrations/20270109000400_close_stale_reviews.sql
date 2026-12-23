-- Closed reports and incidents no longer leave work behind.
--
-- Found while filming the demo (23 December 2026):
-- 1. A pending match review stayed in the officer's queue after its report was dismissed, or its
--    incident was closed. A trigger now closes those reviews, with a note saying why, whichever way
--    the report or incident closed. Nothing is merged; the review is simply no longer open.
-- 2. Unlinking a report that was already closed opened a new, open incident for it. A closed or
--    resolved report can no longer be unlinked.
-- 3. A primary report could not be dismissed while closed reports were still linked to it. Only
--    reports that are still open now count.
--
-- Forward-only. No existing row is changed by this migration: reviews that are already stale stay
-- as they are until someone decides them.
begin;

create function public.niriksha_close_reviews_of_report() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.status in ('closed', 'resolved') and old.status not in ('closed', 'resolved') then
    update public.niriksha_match_candidates
    set decision = 'rejected', reviewed_at = pg_catalog.now(),
        review_note = 'Closed automatically: report ' || new.id || ' was ' || new.status || ' before a person decided. Nothing was merged.'
    where report_id = new.id and decision = 'pending';
  end if;
  return null;
end;
$$;
create trigger niriksha_close_reviews_of_report after update of status on public.sanket_reports
  for each row execute function public.niriksha_close_reviews_of_report();

create function public.niriksha_close_reviews_of_incident() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.status <> 'open' and old.status = 'open' then
    update public.niriksha_match_candidates
    set decision = 'rejected', reviewed_at = pg_catalog.now(),
        review_note = 'Closed automatically: incident ' || new.id || ' was ' || new.status || ' before a person decided. Nothing was merged.'
    where incident_id = new.id and decision = 'pending';
  end if;
  return null;
end;
$$;
create trigger niriksha_close_reviews_of_incident after update of status on public.niriksha_incidents
  for each row execute function public.niriksha_close_reviews_of_incident();

alter function public.niriksha_close_reviews_of_report() owner to postgres;
alter function public.niriksha_close_reviews_of_incident() owner to postgres;
revoke all on function public.niriksha_close_reviews_of_report() from public, anon, authenticated;
revoke all on function public.niriksha_close_reviews_of_incident() from public, anon, authenticated;

create or replace function public.niriksha_unlink_report(p_report_id text, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor jsonb := public.niriksha_actor();
  row_now public.niriksha_incident_reports%rowtype;
  created jsonb;
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if length(reason) < 10 or length(reason) > 1000 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'reason must be 10 to 1000 characters');
  end if;
  perform 1 from public.sanket_reports where id = p_report_id for update;
  -- A closed or resolved report is history: moving it would open a new incident for nobody.
  if exists (select 1 from public.sanket_reports where id = p_report_id and status in ('closed', 'resolved')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'report_closed',
      'message', 'This report is already closed; it stays in its incident''s history.');
  end if;
  select * into row_now from public.niriksha_incident_reports where report_id = p_report_id and ended_at is null;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'report_not_consolidated');
  end if;
  perform 1 from public.niriksha_incidents where id = row_now.incident_id for update;
  select * into row_now from public.niriksha_incident_reports where id = row_now.id;
  if row_now.ended_at is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'stale_membership');
  end if;
  if row_now.role <> 'linked' then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'primary_cannot_be_unlinked',
      'message', 'Replace the primary report first; a primary is never unlinked.');
  end if;

  update public.niriksha_incident_reports
  set ended_at = pg_catalog.now(), ended_by = actor ->> 'label', end_reason = 'unlinked' where id = row_now.id;
  created := public.niriksha_create_incident(p_report_id, 'human', actor ->> 'label', 'unlinked_new', row_now.id,
    null, pg_catalog.jsonb_build_array('unlinked from ' || row_now.incident_id || ': ' || reason));
  perform public.niriksha_mark_priority_dirty(row_now.incident_id);

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values ((actor ->> 'id')::uuid, 'human', actor ->> 'label', 'niriksha_report_unlinked', 'niriksha_incident', row_now.incident_id,
    pg_catalog.jsonb_build_object('report_id', p_report_id, 'ended_membership_id', row_now.id,
      'new_incident_id', created ->> 'incidentId', 'reason', reason));
  return pg_catalog.jsonb_build_object('ok', true, 'previousIncidentId', row_now.incident_id,
    'incidentId', created ->> 'incidentId', 'membershipId', (created ->> 'membershipId')::bigint);
end;
$$;

create or replace function public.ops_dismiss_report(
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
      -- Only reports still open count: closed ones stay in the incident's history.
      select count(*) into other_members from public.niriksha_incident_reports m
      join public.sanket_reports r on r.id = m.report_id
      where m.incident_id = membership.incident_id and m.ended_at is null and m.id <> membership.id
        and r.status not in ('closed', 'resolved');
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

commit;

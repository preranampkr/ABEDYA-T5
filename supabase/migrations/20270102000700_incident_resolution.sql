-- The incident record reflects resolution.
--
-- Until now an incident stayed 'open' after its rescue was resolved: only the primary report
-- became 'resolved'. Readers compensated (niriksha_incident_accepts_reports, the situation
-- summary and the Command Centre derive "over" from the primary report), but others did not:
-- staff could still override the priority of a finished incident or replace its primary, and
-- the incident_open guard and NIRIKSHA's primary-review step treated it as live.
--
-- Now, when an incident's primary report becomes 'resolved', the incident becomes 'resolved'
-- in the same transaction (resolved_at, audit 'niriksha_incident_resolved'). A resolved
-- incident accepts no new reports, priority changes or primary replacement; its members and
-- history are kept. Readers that compare with 'open' need no change; the integrity check
-- (niriksha_check_incident) treats 'resolved' like 'open' and 'closed' (one active primary).
-- The existing compensations stay as a second line of defence.
--
-- Existing records are NOT changed by this migration. niriksha_resolved_incident_backlog()
-- lists open incidents whose primary is already resolved, and
-- niriksha_mark_resolved_incidents(p_confirm) marks them (service role or admin; run only
-- with approval).
--
-- Forward-only.
begin;

alter table public.niriksha_incidents drop constraint niriksha_incidents_status_check;
alter table public.niriksha_incidents add constraint niriksha_incidents_status_check
  check (status in ('open', 'resolved', 'closed', 'merged'));
alter table public.niriksha_incidents add column resolved_at timestamptz;
alter table public.niriksha_incidents add constraint niriksha_resolved_shape
  check (status <> 'resolved' or resolved_at is not null);

-- niriksha_check_incident: latest definition from 20261220000500_niriksha_consolidation.sql; 'resolved' keeps one active primary.
create or replace function public.niriksha_check_incident(p_incident text) returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  inc public.niriksha_incidents%rowtype;
  ptr public.niriksha_incident_reports%rowtype;
  target public.niriksha_incidents%rowtype;
  active_primaries integer;
  active_members integer;
  bad_scope integer;
begin
  select * into inc from public.niriksha_incidents where id = p_incident for update;
  if not found then
    raise exception using errcode = 'check_violation',
      message = 'niriksha_incident_integrity: ' || p_incident || ': missing incident';
  end if;
  select * into ptr from public.niriksha_incident_reports where id = inc.primary_membership_id;
  select count(*) filter (where role = 'primary'), count(*) into active_primaries, active_members
  from public.niriksha_incident_reports where incident_id = p_incident and ended_at is null;
  select count(*) into bad_scope
  from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
  where m.incident_id = p_incident and m.ended_at is null
    and r.simulation_run_id is distinct from inc.simulation_run_id;

  if ptr.id is null or ptr.incident_id <> p_incident or ptr.role <> 'primary' then
    raise exception using errcode = 'check_violation',
      message = 'niriksha_incident_integrity: ' || p_incident || ': pointer is not a primary row of this incident';
  end if;
  if bad_scope > 0 then
    raise exception using errcode = 'check_violation',
      message = 'niriksha_incident_integrity: ' || p_incident || ': member outside simulation scope';
  end if;

  if inc.status in ('open', 'resolved', 'closed') then
    if ptr.ended_at is not null or active_primaries <> 1 then
      raise exception using errcode = 'check_violation',
        message = 'niriksha_incident_integrity: ' || p_incident || ': needs exactly one active primary, the pointer row';
    end if;
  else
    if active_members <> 0 then
      raise exception using errcode = 'check_violation',
        message = 'niriksha_incident_integrity: ' || p_incident || ': merged incident has active members';
    end if;
    select * into target from public.niriksha_incidents where id = inc.merged_into;
    if not found or target.status = 'merged' then
      raise exception using errcode = 'check_violation',
        message = 'niriksha_incident_integrity: ' || p_incident || ': merge target missing or itself merged';
    end if;
    if exists (select 1 from public.niriksha_incidents where merged_into = p_incident) then
      raise exception using errcode = 'check_violation',
        message = 'niriksha_incident_integrity: ' || p_incident || ': a merge target cannot itself be merged';
    end if;
  end if;
end;
$$;

-- niriksha_on_report_change: latest definition from 20261220000500_niriksha_consolidation.sql; resolves the incident.
create or replace function public.niriksha_on_report_change() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  membership public.niriksha_incident_reports%rowtype;
  reason text;
  inc public.niriksha_incidents%rowtype;
begin
  select * into membership from public.niriksha_incident_reports where report_id = new.id and ended_at is null;
  if not found then
    return null;
  end if;
  if new.verification_status is distinct from old.verification_status then
    perform public.niriksha_mark_priority_dirty(membership.incident_id);
  end if;
  if membership.role <> 'primary' then
    return null;
  end if;
  -- The primary report's rescue is resolved: the incident is resolved too (once, audited).
  if new.status = 'resolved' and old.status is distinct from 'resolved' then
    select * into inc from public.niriksha_incidents where id = membership.incident_id for update;
    if inc.status = 'open' then
      update public.niriksha_incidents
      set status = 'resolved', resolved_at = pg_catalog.now(), primary_review_reason = null, updated_at = pg_catalog.now()
      where id = inc.id;
      insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
      values (auth.uid(), case when auth.uid() is null then 'system' else 'human' end, 'NIRIKSHA incident lifecycle',
        'niriksha_incident_resolved', 'niriksha_incident', inc.id,
        pg_catalog.jsonb_build_object('primaryReportId', new.id, 'previousStatus', inc.status));
    end if;
    return null;
  end if;
  if new.verification_status = 'disputed' and old.verification_status is distinct from 'disputed' then
    reason := 'primary_disputed';
  elsif new.status = 'closed' and old.status not in ('resolved', 'closed') then
    reason := 'primary_withdrawn';
  else
    return null;
  end if;
  select * into inc from public.niriksha_incidents where id = membership.incident_id for update;
  if inc.status <> 'open' then
    return null;
  end if;
  update public.niriksha_incidents set primary_review_reason = reason, updated_at = pg_catalog.now()
  where id = inc.id;
  perform public.agent_emit_event('incident.primary_review_needed', 'incident', inc.id,
    pg_catalog.jsonb_build_object('incidentId', inc.id, 'reportId', new.id, 'membershipId', membership.id,
      'reason', reason),
    new.id, inc.simulation_run_id,
    'incident.primary_review_needed:' || inc.id || ':' || membership.id || ':' || reason);
  return null;
end;
$$;

create function public.niriksha_resolved_incident_backlog() returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('incidentId', i.id, 'primaryReportId', r.id,
    'reportStatus', r.status, 'reportUpdatedAt', r.updated_at, 'simulated', i.simulation_run_id is not null) order by i.id), '[]'::jsonb)
  from public.niriksha_incidents i
  join public.niriksha_incident_reports m on m.id = i.primary_membership_id
  join public.sanket_reports r on r.id = m.report_id
  where i.status = 'open' and r.status in ('resolved', 'closed')
    and exists (select 1 from public.sanket_report_status_history h where h.report_id = r.id and h.to_status = 'resolved')
$$;

create function public.niriksha_mark_resolved_incidents(p_confirm text) returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  rec record;
  n integer := 0;
begin
  if auth.uid() is not null and not public.has_active_role('admin') then
    raise exception 'Admin access is required' using errcode = '42501';
  end if;
  if p_confirm is distinct from 'mark resolved incidents' then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_confirmed',
      'message', 'Pass ''mark resolved incidents'' to confirm. Nothing was changed.', 'backlog', public.niriksha_resolved_incident_backlog());
  end if;
  for rec in select (x ->> 'incidentId') as id, (x ->> 'primaryReportId') as report
             from pg_catalog.jsonb_array_elements(public.niriksha_resolved_incident_backlog()) x loop
    update public.niriksha_incidents
    set status = 'resolved', resolved_at = coalesce((select max(h.created_at) from public.sanket_report_status_history h
                                                     where h.report_id = rec.report and h.to_status = 'resolved'), pg_catalog.now()),
        primary_review_reason = null, updated_at = pg_catalog.now()
    where id = rec.id and status = 'open';
    if found then
      n := n + 1;
      insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
      values (auth.uid(), case when auth.uid() is null then 'system' else 'human' end, 'NIRIKSHA incident lifecycle backfill',
        'niriksha_incident_resolved', 'niriksha_incident', rec.id,
        pg_catalog.jsonb_build_object('primaryReportId', rec.report, 'previousStatus', 'open', 'backfill', true));
    end if;
  end loop;
  return pg_catalog.jsonb_build_object('ok', true, 'marked', n);
end;
$$;

alter function public.niriksha_resolved_incident_backlog() owner to postgres;
alter function public.niriksha_mark_resolved_incidents(text) owner to postgres;
revoke all on function public.niriksha_resolved_incident_backlog() from public, anon, authenticated;
revoke all on function public.niriksha_mark_resolved_incidents(text) from public, anon;
grant execute on function public.niriksha_resolved_incident_backlog() to service_role;
grant execute on function public.niriksha_mark_resolved_incidents(text) to authenticated, service_role;

commit;

-- NIRIKSHA pictures for incidents that never had one.
--
-- Pictures were recorded only when an incident's reports changed, so incidents created before
-- the analysis existed showed "No comparison recorded yet".
-- 1. ops_refresh_incident_picture(incident): a helper or admin asks NIRIKSHA to compare the
--    incident's reports now. A picture is added only when none exists or it would differ; the
--    request is audited. Reports are never changed.
-- 2. A one-time backfill records the first picture of every incident that has active reports and
--    no picture yet (cause "initial_backfill"). It only adds rows to the append-only history.
--
-- Forward-only.
begin;

create function public.ops_refresh_incident_picture(p_incident text) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  before_count integer;
  after_count integer;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Approved, active helper access is required.');
  end if;
  if not exists (select 1 from public.niriksha_incident_reports where incident_id = p_incident and ended_at is null) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'incident_not_found', 'message', 'Incident not found or it has no reports.');
  end if;
  select count(*) into before_count from public.niriksha_incident_pictures where incident_id = p_incident;
  perform public.niriksha_record_picture(p_incident, 'refreshed_by_staff');
  select count(*) into after_count from public.niriksha_incident_pictures where incident_id = p_incident;
  insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'niriksha_picture_refreshed', 'niriksha_incident', p_incident,
    pg_catalog.jsonb_build_object('recorded', after_count > before_count));
  return pg_catalog.jsonb_build_object('ok', true, 'recorded', after_count > before_count, 'versions', after_count);
end;
$$;

alter function public.ops_refresh_incident_picture(text) owner to postgres;
revoke all on function public.ops_refresh_incident_picture(text) from public, anon;
grant execute on function public.ops_refresh_incident_picture(text) to authenticated;

-- One-time backfill: first pictures only.
do $$
declare
  inc text;
begin
  for inc in
    select distinct m.incident_id from public.niriksha_incident_reports m
    where m.ended_at is null
      and not exists (select 1 from public.niriksha_incident_pictures p where p.incident_id = m.incident_id)
    order by m.incident_id
  loop
    perform public.niriksha_record_picture(inc, 'initial_backfill');
  end loop;
end;
$$;

commit;

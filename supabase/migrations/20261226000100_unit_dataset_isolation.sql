-- Response units stay in their incident's dataset.
--
-- A live incident may only be served by a live unit, a staging test incident only by a
-- test unit, and a simulated incident only by a unit of the same simulation run.
-- Until now only the simulation run was compared, so a test record could be offered or
-- given a live unit (both have no simulation run), and reassignment compared nothing.
--
-- 1. ops_unit_scope_error: the single rule, comparing ops_dataset_of on both sides and
--    the simulation run.
-- 2. sena_dispatch_orders_scope_guard: a trigger on every new order and every change of
--    an order's unit or incident. Every dispatch path writes here (human dispatch, agent
--    dispatch on approval, reassignment), so none can bypass it. It raises SQLSTATE AB409,
--    which the SENA API reports as 409 dataset_mismatch; the agent executor records the
--    action as failed with the message. It adds no lock: it reads the unit and report rows
--    the dispatch functions have already locked.
-- 3. agent_candidate_units (RAKSHA's search) only returns units of the incident's dataset,
--    so RAKSHA never proposes a unit the trigger would refuse.
--
-- Forward-only. No existing record changes; existing orders are only checked again if
-- their unit or incident changes.
begin;

create function public.ops_unit_scope_error(p_report_id text, p_unit_id text)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  report_dataset text;
  unit_dataset text;
begin
  select * into report_row from public.sanket_reports where id = p_report_id;
  select * into unit_row from public.sena_response_units where id = p_unit_id;
  if report_row.id is null or unit_row.id is null then
    return null;  -- the dispatch functions report missing rows themselves
  end if;
  report_dataset := public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary);
  unit_dataset := public.ops_dataset_of(unit_row.simulation_run_id, unit_row.id, unit_row.name);
  if report_dataset is distinct from unit_dataset then
    return 'Unit ' || unit_row.id || ' belongs to ' || replace(unit_dataset, '_', ' ') || ' data and cannot serve a '
      || replace(report_dataset, '_', ' ') || ' incident.';
  end if;
  if report_row.simulation_run_id is distinct from unit_row.simulation_run_id then
    return 'Unit ' || unit_row.id || ' belongs to a different simulation run than this incident.';
  end if;
  return null;
end;
$$;

create function public.sena_dispatch_orders_scope_guard() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  problem text := public.ops_unit_scope_error(new.incident_id, new.unit_id);
begin
  if problem is not null then
    raise exception '%', problem using errcode = 'AB409', hint = 'dataset_mismatch';
  end if;
  return new;
end;
$$;

create trigger sena_dispatch_orders_scope_guard
  before insert or update of unit_id, incident_id on public.sena_dispatch_orders
  for each row execute function public.sena_dispatch_orders_scope_guard();

-- RAKSHA's search: available units of the incident's own dataset (and simulation run).
create or replace function public.agent_candidate_units(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', u.id, 'name', u.name, 'agency', u.agency, 'capabilities', pg_catalog.to_jsonb(u.capabilities),
      'personnelCount', u.personnel_count,
      'distanceKm', case when r.latitude is null or (u.current_location ->> 'latitude') is null then null
        else round(public.agent_haversine_km(r.latitude, r.longitude,
          (u.current_location ->> 'latitude')::double precision,
          (u.current_location ->> 'longitude')::double precision)::numeric, 2) end)
    order by u.id), '[]'::jsonb)
  from public.sanket_reports r
  join public.sena_response_units u
    on u.simulation_run_id is not distinct from r.simulation_run_id
   and public.ops_dataset_of(u.simulation_run_id, u.id, u.name) = public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
   and u.status = 'available' and u.assigned_incident_id is null
  where r.id = p_report_id
$$;

alter function public.ops_unit_scope_error(text, text) owner to postgres;
alter function public.sena_dispatch_orders_scope_guard() owner to postgres;
alter function public.agent_candidate_units(text) owner to postgres;
revoke all on function public.ops_unit_scope_error(text, text) from public, anon, authenticated;
revoke all on function public.sena_dispatch_orders_scope_guard() from public, anon, authenticated;

commit;

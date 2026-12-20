begin;

-- Operations dataset isolation and server-side situation figures.
--
-- Records belong to one of three datasets, derived (never stored) from what is
-- already on each row, so no existing record changes:
--   simulation    simulation_run_id is set (scenarios, the Udupi replay seed)
--   test_fixture  staging validation data: summaries/names starting "[STAGING TEST]"
--                 or "[STG]", unit ids starting "UNIT-STGTEST-"
--   live          everything else
--
-- Dataset modes decide what an operations screen may count or act on:
--   live_demo  live only (the default; fixtures and simulations never appear)
--   qa         every dataset
--   replay     simulation only, optionally one run
--
-- ops_situation_summary computes the headline figures on the server, for active
-- helpers and admins only (the same rule as get_medha_incidents), so a client cannot
-- inflate KPIs with records it filtered badly.
-- It also reports the unit accounting invariant:
--   total_units = available + deployed + maintenance  and  active_orders <= deployed
-- ("maintenance" is the unit status 'rest'), plus any unit holding an active
-- order while not deployed.

create function public.ops_dataset_of(p_simulation_run_id uuid, p_entity_id text, p_label text)
returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case
    when p_simulation_run_id is not null then 'simulation'
    when coalesce(p_entity_id, '') like 'UNIT-STGTEST-%'
      or coalesce(p_label, '') like '[STAGING TEST]%'
      or coalesce(p_label, '') like '[STG]%' then 'test_fixture'
    else 'live'
  end
$$;

comment on function public.ops_dataset_of(uuid, text, text) is
  'Dataset of a record (live, test_fixture or simulation), derived from its simulation run, id and label.';

create function public.ops_dataset_visible(p_mode text, p_dataset text, p_simulation_run_id uuid, p_replay_run_id uuid)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case p_mode
    when 'live_demo' then p_dataset = 'live'
    when 'qa' then true
    when 'replay' then p_dataset = 'simulation'
      and (p_replay_run_id is null or p_simulation_run_id = p_replay_run_id)
    else false
  end
$$;

comment on function public.ops_dataset_visible(text, text, uuid, uuid) is
  'Whether a record of the given dataset belongs in a screen running in the given dataset mode.';

create function public.ops_assert_dataset_mode(p_mode text)
returns void
language plpgsql
immutable
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_mode is null or p_mode not in ('live_demo', 'qa', 'replay') then
    raise exception 'dataset mode must be live_demo, qa or replay' using errcode = '22023';
  end if;
end;
$$;

/** Dataset of a report (by id), for callers that only hold the id. */
create function public.ops_report_dataset(p_report_id text)
returns text
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
  from public.sanket_reports r where r.id = p_report_id
$$;

create function public.ops_situation_summary(p_mode text default 'live_demo', p_replay_run_id uuid default null)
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
    where o.status not in ('resolved', 'reassigned')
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

comment on function public.ops_situation_summary(text, uuid) is
  'Server-computed operations figures for one dataset mode (active helpers and admins), with the unit accounting invariant.';

revoke all on function public.ops_dataset_of(uuid, text, text) from public;
revoke all on function public.ops_dataset_visible(text, text, uuid, uuid) from public;
revoke all on function public.ops_assert_dataset_mode(text) from public;
revoke all on function public.ops_report_dataset(text) from public, anon, authenticated;
revoke all on function public.ops_situation_summary(text, uuid) from public, anon;
grant execute on function public.ops_dataset_of(uuid, text, text) to authenticated, service_role;
grant execute on function public.ops_dataset_visible(text, text, uuid, uuid) to authenticated, service_role;
grant execute on function public.ops_assert_dataset_mode(text) to authenticated, service_role;
grant execute on function public.ops_report_dataset(text) to service_role;
grant execute on function public.ops_situation_summary(text, uuid) to authenticated, service_role;

commit;

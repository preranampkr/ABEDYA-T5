-- Situation figures: an incident whose primary report is resolved or closed no longer
-- counts as open.
--
-- NIRIKSHA keeps an incident row open after its rescue is resolved, and the rest of the
-- system already treats such an incident as finished: niriksha_incident_accepts_reports
-- links no new report into it and the Command Centre queue leaves it out. Only
-- ops_situation_summary counted the row status alone, so the header showed resolved
-- incidents as open and critical. This applies the same rule there.
--
-- Forward-only. Only this read function changes; no record, policy or grant changes.
begin;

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


commit;

-- Liveness thresholds that match the hosted worker.
--
-- Why: the hosted worker (supabase/ops/hosted_worker_enable.sql) runs when work is queued and at
-- least once a minute, so its heartbeat is up to ~60 s old between runs. With "healthy" at 30 s the
-- Command Centre showed MANUAL MODE for about half of every minute while everything worked.
-- Healthy is now up to 90 s (one missed minute tolerated) and dead after 300 s (five missed runs),
-- so a stopped worker is still reported within five minutes. Only the two constants change; the
-- function is otherwise a verbatim copy of 20261222000100. No row is touched.

create or replace function public.ops_system_health_core()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  healthy_seconds constant integer := 90;
  dead_seconds constant integer := 300;
  agents jsonb;
  enabled_count integer;
  healthy_count integer;
  cap text;
  effective text;
  reason text;
  newest timestamptz;
begin
  with a as (
    select r.agent, r.enabled, r.last_heartbeat_at, r.last_worker,
      case when r.last_heartbeat_at is null then null
        else floor(extract(epoch from pg_catalog.now() - r.last_heartbeat_at))::integer end as age
    from public.agent_registry r
  ), s as (
    select a.*, case
      when not a.enabled then 'disabled'
      when a.age is null then 'never'
      when a.age <= healthy_seconds then 'healthy'
      when a.age <= dead_seconds then 'stale'
      else 'dead' end as state
    from a
  )
  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'agent', agent, 'enabled', enabled, 'lastHeartbeatAt', last_heartbeat_at, 'lastWorker', last_worker,
      'ageSeconds', age, 'state', state) order by agent),
    count(*) filter (where enabled), count(*) filter (where state = 'healthy'), max(last_heartbeat_at)
  into agents, enabled_count, healthy_count, newest
  from s;

  select global_mode_cap into cap from public.autonomy_controls limit 1;

  if enabled_count = 0 then
    effective := 'manual';
    reason := 'Every agent is switched off. Responders act directly; nothing is automated.';
  elsif healthy_count = enabled_count then
    effective := coalesce(cap, 'automatic');
    reason := null;
  elsif healthy_count = 0 then
    effective := 'manual';
    reason := case when newest is null then 'No worker has ever connected. Nothing is processed automatically.'
      else 'No worker heartbeat for ' || floor(extract(epoch from pg_catalog.now() - newest) / 60)::integer
        || ' min. Nothing is processed automatically; act on incidents directly.' end;
  else
    effective := 'degraded';
    reason := (enabled_count - healthy_count) || ' of ' || enabled_count
      || ' agents have no recent heartbeat. Their work waits until they reconnect.';
  end if;

  return pg_catalog.jsonb_build_object(
    'checkedAt', pg_catalog.now(),
    'ttl', pg_catalog.jsonb_build_object('healthySeconds', healthy_seconds, 'deadSeconds', dead_seconds),
    'configuredCap', cap,
    'effectiveMode', effective,
    'automationLive', effective in ('automatic', 'supervised', 'shadow'),
    'reason', reason,
    'agents', coalesce(agents, '[]'::jsonb));
end;
$$;

revoke all on function public.ops_system_health_core() from public, anon, authenticated;

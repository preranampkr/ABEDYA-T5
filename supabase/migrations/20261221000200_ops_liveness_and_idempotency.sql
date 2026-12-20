begin;

-- Worker liveness and idempotent operator mutations.
--
-- 1. ops_system_health: a server-derived health state from agent heartbeats.
--    The worker heartbeats every cycle (default poll 2 s). An agent is
--      healthy  heartbeat within 30 s
--      stale    heartbeat within 120 s
--      dead     older than 120 s
--      never    no heartbeat recorded
--      disabled switched off by an administrator
--    The effective mode is the configured autonomy cap only while every enabled
--    agent is healthy. Otherwise it is 'degraded' (some agents unhealthy) or
--    'manual' (none healthy): automation is not running and responders must act
--    themselves. Clients must show this state, never the configured cap alone.
--
-- 2. ops_decide_action / ops_dispatch: approval and dispatch with an idempotency
--    key. The first call with a key runs and stores its response; a retry with the
--    same key, actor and request returns that stored response (replayed: true)
--    without running again. Reusing a key for a different request is refused.
--    Calls with the same key are serialised by an advisory lock. Different keys
--    for the same action or incident are still serialised by the existing row
--    locks and unique indexes, so the second always gets a deterministic refusal
--    (action_not_pending, incident_already_dispatched, unit_unavailable).
--    Both also refuse to act on a record outside the caller's dataset mode, so a
--    live screen cannot approve or dispatch staging fixtures.
--
-- Existing functions, policies and records are unchanged.

create function public.ops_system_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  healthy_seconds constant integer := 30;
  dead_seconds constant integer := 120;
  agents jsonb;
  enabled_count integer;
  healthy_count integer;
  cap text;
  effective text;
  reason text;
  newest timestamptz;
begin
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;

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

comment on function public.ops_system_health() is
  'Server-derived worker health from heartbeat TTLs (30 s healthy, 120 s dead) and the effective autonomy mode.';

-- ---------------------------------------------------------------------------
-- Idempotency receipts
-- ---------------------------------------------------------------------------

create table public.ops_mutation_receipts (
  idempotency_key text primary key check (length(idempotency_key) between 8 and 200),
  actor_id uuid not null references public.user_profiles(id) on delete restrict,
  operation text not null check (operation in ('decide_action', 'dispatch')),
  request jsonb not null,
  response jsonb not null,
  created_at timestamptz not null default pg_catalog.now()
);

comment on table public.ops_mutation_receipts is
  'One row per idempotent operator mutation: the stored response a retry with the same key receives.';

alter table public.ops_mutation_receipts enable row level security;
revoke all on public.ops_mutation_receipts from public, anon, authenticated;
grant select on public.ops_mutation_receipts to service_role;

-- Returns the stored response for a key (with replayed: true), a refusal if the
-- key was used for something else, or null when the caller should run the mutation.
create function public.ops_receipt_lookup(p_key text, p_actor uuid, p_operation text, p_request jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  existing public.ops_mutation_receipts%rowtype;
begin
  if p_key is null or length(pg_catalog.btrim(p_key)) < 8 or length(p_key) > 200 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'An idempotency key of 8 to 200 characters is required.');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ops_receipt:' || p_key, 0));
  select * into existing from public.ops_mutation_receipts where idempotency_key = p_key;
  if not found then
    return null;
  end if;
  if existing.actor_id <> p_actor or existing.operation <> p_operation or existing.request <> p_request then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'idempotency_key_reused',
      'message', 'This idempotency key was already used for a different request.');
  end if;
  return existing.response || pg_catalog.jsonb_build_object('replayed', true);
end;
$$;

create function public.ops_decide_action(
  p_idempotency_key text,
  p_action_id uuid,
  p_decision text,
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
  request jsonb := pg_catalog.jsonb_build_object('actionId', p_action_id, 'decision', p_decision,
    'reason', pg_catalog.btrim(coalesce(p_reason, '')), 'mode', p_dataset_mode);
  prior jsonb;
  action_row public.agent_actions%rowtype;
  dataset text;
  result jsonb;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'decide_action', request);
  if prior is not null then
    return prior;
  end if;

  select * into action_row from public.agent_actions where id = p_action_id;
  if found then
    dataset := public.ops_dataset_of(action_row.simulation_run_id, action_row.target_id,
      (select summary from public.sanket_reports where id = action_row.target_id));
    if not public.ops_dataset_visible(p_dataset_mode, dataset, action_row.simulation_run_id, null) then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
        'message', 'This decision belongs to ' || replace(dataset, '_', ' ') || ' data, which this screen does not act on.');
    end if;
  end if;
  if result is null then
    result := public.agent_decide_action(p_action_id, p_decision, p_reason, null);
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'decide_action', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false);
end;
$$;

create function public.ops_dispatch(
  p_idempotency_key text,
  p_incident_id text,
  p_unit_id text,
  p_priority text,
  p_mission_brief text,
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
  request jsonb := pg_catalog.jsonb_build_object('incidentId', p_incident_id, 'unitId', p_unit_id,
    'priority', p_priority, 'missionBrief', p_mission_brief, 'mode', p_dataset_mode);
  prior jsonb;
  report_run uuid;
  report_dataset text;
  unit_run uuid;
  unit_dataset text;
  result jsonb;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'dispatch', request);
  if prior is not null then
    return prior;
  end if;

  select r.simulation_run_id, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
  into report_run, report_dataset from public.sanket_reports r where r.id = p_incident_id;
  select u.simulation_run_id, public.ops_dataset_of(u.simulation_run_id, u.id, u.name)
  into unit_run, unit_dataset from public.sena_response_units u where u.id = p_unit_id;

  if (report_dataset is not null and not public.ops_dataset_visible(p_dataset_mode, report_dataset, report_run, null))
     or (unit_dataset is not null and not public.ops_dataset_visible(p_dataset_mode, unit_dataset, unit_run, null)) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
      'message', 'The incident or unit belongs to data this screen does not act on.');
  else
    result := public.sena_commit_assignment(p_incident_id, p_unit_id, p_priority, p_mission_brief);
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'dispatch', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false);
end;
$$;

comment on function public.ops_decide_action(text, uuid, text, text, text) is
  'Idempotent approve/reject of an agent proposal, refused outside the caller''s dataset mode.';
comment on function public.ops_dispatch(text, text, text, text, text, text) is
  'Idempotent manual dispatch through sena_commit_assignment, refused outside the caller''s dataset mode.';

revoke all on function public.ops_system_health() from public, anon;
revoke all on function public.ops_receipt_lookup(text, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.ops_decide_action(text, uuid, text, text, text) from public, anon;
revoke all on function public.ops_dispatch(text, text, text, text, text, text) from public, anon;
grant execute on function public.ops_system_health() to authenticated, service_role;
grant execute on function public.ops_decide_action(text, uuid, text, text, text) to authenticated;
grant execute on function public.ops_dispatch(text, text, text, text, text, text) to authenticated;

commit;

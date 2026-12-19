begin;

-- ============================================================================
-- ABHEDYA autonomy runtime: four agents, one orchestrator, one executor.
--
--   NIRIKSHA (निरीक्षा)  incident intelligence: observations -> risk
--   TATPAR   (तत्पर)    triage and assessment: priority, verification
--   RAKSHA   (रक्षा)     resource allocation and dispatch
--   SANDESH  (संदेश)    communication and alerts
--
-- Flow: a domain change (through an existing RPC or core function) fires a
-- trigger -> agent_events -> agent_routes (the orchestrator) -> agent_tasks.
-- The worker claims a task, the agent decides, and proposes an action through
-- agent_propose_action. The executor (this file, the only place policies live)
-- resolves the execution mode, runs deterministic guards and then records,
-- requests approval, escalates or executes the action through the same core
-- functions humans use. Executed actions change domain state, which emits the
-- next event, so agents trigger downstream agents automatically.
--
-- LLM output never authorizes anything: modes come from execution_policies,
-- autonomy_controls and agent_registry; guards are SQL; cores re-check
-- every invariant. Legacy tables (sanket_*, medha_*, sena_*) keep their names.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Registry, policies and controls
-- ----------------------------------------------------------------------------
create table public.agent_registry (
  agent text primary key check (agent in ('NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH')),
  display_name text not null,
  native_name text not null,
  responsibility text not null,
  enabled boolean not null default true,
  last_heartbeat_at timestamptz,
  last_worker text,
  updated_at timestamptz not null default pg_catalog.now()
);

insert into public.agent_registry (agent, display_name, native_name, responsibility) values
  ('NIRIKSHA', 'NIRIKSHA', 'निरीक्षा', 'Incident intelligence: monitors environmental data and generates risk events.'),
  ('TATPAR', 'TATPAR', 'तत्पर', 'Triage and assessment: authoritative priority and verification of incidents.'),
  ('RAKSHA', 'RAKSHA', 'रक्षा', 'Resource allocation and dispatch: matches available units to verified incidents.'),
  ('SANDESH', 'SANDESH', 'संदेश', 'Communication and alerts: messages built only from verified system facts.');

create table public.execution_policies (
  action_type text primary key,
  agent text not null references public.agent_registry(agent),
  description text not null,
  mode_real text not null check (mode_real in ('shadow', 'supervised', 'automatic', 'escalation')),
  mode_simulated text not null check (mode_simulated in ('shadow', 'supervised', 'automatic', 'escalation')),
  guards jsonb not null default '{}'::jsonb check (jsonb_typeof(guards) = 'object'),
  approver_role public.user_role not null default 'helper',
  consequential boolean not null,
  updated_by uuid references public.user_profiles(id) on delete set null,
  updated_at timestamptz not null default pg_catalog.now(),
  check (split_part(action_type, '.', 1) = lower(agent))
);

-- Defaults: every agent runs autonomously. Consequential real-world actions are
-- supervised until their policies have been validated; simulated ones run
-- automatically. Admins change these with set_execution_policy.
insert into public.execution_policies
  (action_type, agent, description, mode_real, mode_simulated, guards, approver_role, consequential) values
  ('niriksha.record_risk', 'NIRIKSHA', 'Record a risk assessment derived from an observation.',
    'automatic', 'automatic', '{"max_observation_age_minutes": 180}', 'helper', false),
  ('tatpar.assess_incident', 'TATPAR', 'Compute and store the authoritative MEDHA priority.',
    'automatic', 'automatic', '{}', 'helper', false),
  ('tatpar.verify_incident', 'TATPAR', 'Mark an assessed incident as verified.',
    'supervised', 'automatic', '{"min_confidence": 0.6}', 'helper', true),
  ('raksha.dispatch_unit', 'RAKSHA', 'Commit an available unit to a verified incident.',
    'supervised', 'automatic', '{"max_distance_km": 80}', 'helper', true),
  ('sandesh.citizen_update', 'SANDESH', 'Publish an in-app status update to the reporting citizen.',
    'automatic', 'automatic', '{"max_length": 600}', 'helper', false),
  ('sandesh.public_alert', 'SANDESH', 'Publish an in-app public risk alert for a district.',
    'supervised', 'automatic', '{"max_length": 600, "min_level": "high"}', 'admin', true);

create table public.autonomy_controls (
  id boolean primary key default true check (id),
  global_mode_cap text not null default 'automatic' check (global_mode_cap in ('shadow', 'supervised', 'automatic')),
  reason text,
  set_by uuid references public.user_profiles(id) on delete set null,
  set_at timestamptz not null default pg_catalog.now()
);
insert into public.autonomy_controls (id, global_mode_cap, reason) values (true, 'automatic', 'Initial default');

-- ----------------------------------------------------------------------------
-- Event store, orchestrator routing and task queue
-- ----------------------------------------------------------------------------
create table public.agent_events (
  id bigint generated always as identity primary key,
  event_type text not null,
  aggregate_type text not null,
  aggregate_id text not null,
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  correlation_id text not null,
  causation_action_id uuid,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  idempotency_key text not null unique,
  created_at timestamptz not null default pg_catalog.now()
);
create index agent_events_correlation_idx on public.agent_events (correlation_id, id);
create index agent_events_created_idx on public.agent_events (created_at desc);

create table public.agent_routes (
  event_type text not null,
  agent text not null references public.agent_registry(agent),
  primary key (event_type, agent)
);
insert into public.agent_routes (event_type, agent) values
  ('observation.recorded', 'NIRIKSHA'),
  ('incident.reported', 'TATPAR'),
  ('incident.assessed', 'TATPAR'),
  ('incident.assessed', 'SANDESH'),
  ('incident.verified', 'RAKSHA'),
  ('dispatch.committed', 'SANDESH'),
  ('dispatch.stage_changed', 'SANDESH'),
  ('dispatch.resolved', 'SANDESH'),
  ('risk.assessed', 'SANDESH');

create table public.agent_tasks (
  id bigint generated always as identity primary key,
  agent text not null references public.agent_registry(agent),
  event_id bigint not null references public.agent_events(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'running', 'succeeded', 'dead')),
  attempt integer not null default 0 check (attempt >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  run_after timestamptz not null default pg_catalog.now(),
  lease_owner text,
  lease_expires_at timestamptz,
  output jsonb,
  last_error text,
  correlation_id text not null,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  unique (agent, event_id)
);
create index agent_tasks_claim_idx on public.agent_tasks (status, run_after, id);

-- ----------------------------------------------------------------------------
-- Actions (one row per agent decision)
-- ----------------------------------------------------------------------------
create table public.agent_actions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  task_id bigint references public.agent_tasks(id) on delete set null,
  agent text not null references public.agent_registry(agent),
  action_type text not null references public.execution_policies(action_type),
  target_id text not null,
  args jsonb not null check (jsonb_typeof(args) = 'object'),
  rationale text,
  idempotency_key text not null unique,
  simulated boolean not null,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  correlation_id text not null,
  resolved_mode text not null check (resolved_mode in ('shadow', 'supervised', 'automatic', 'escalation')),
  mode_inputs jsonb not null,
  guard_results jsonb not null default '[]'::jsonb,
  status text not null check (status in (
    'shadowed', 'awaiting_approval', 'escalated', 'executed', 'failed', 'rejected', 'cancelled'
  )),
  result jsonb,
  error jsonb,
  executed_by_kind text check (executed_by_kind in ('agent', 'human')),
  decided_by uuid references public.user_profiles(id) on delete set null,
  decided_at timestamptz,
  decision_reason text,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now()
);
create index agent_actions_status_idx on public.agent_actions (status, created_at desc);
create index agent_actions_correlation_idx on public.agent_actions (correlation_id, created_at);

-- ----------------------------------------------------------------------------
-- NIRIKSHA and SANDESH stores
-- ----------------------------------------------------------------------------
create table public.niriksha_observations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  source text not null check (length(pg_catalog.btrim(source)) between 1 and 120),
  district text not null,
  latitude double precision,
  longitude double precision,
  observed_at timestamptz not null,
  metrics jsonb not null check (jsonb_typeof(metrics) = 'object'),
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  recorded_at timestamptz not null default pg_catalog.now()
);
create index niriksha_observations_recent_idx on public.niriksha_observations (district, observed_at desc);

create table public.niriksha_risk_assessments (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  observation_id uuid not null unique references public.niriksha_observations(id) on delete cascade,
  district text not null,
  level text not null check (level in ('low', 'moderate', 'high', 'severe')),
  score integer not null check (score between 0 and 100),
  reasons jsonb not null check (jsonb_typeof(reasons) = 'array'),
  algorithm_version text not null,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  action_id uuid references public.agent_actions(id) on delete set null,
  assessed_at timestamptz not null default pg_catalog.now()
);

create table public.sandesh_messages (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  audience text not null check (audience in ('citizen', 'public')),
  report_id text references public.sanket_reports(id) on delete cascade,
  district text,
  language text not null default 'en' check (language in ('en', 'kn', 'hi')),
  body text not null check (length(pg_catalog.btrim(body)) between 1 and 1000),
  fact_refs jsonb not null check (jsonb_typeof(fact_refs) = 'array' and jsonb_array_length(fact_refs) > 0),
  composed_by text not null check (composed_by in ('template', 'llm')),
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  action_id uuid references public.agent_actions(id) on delete set null,
  published_at timestamptz not null default pg_catalog.now(),
  check ((audience = 'citizen' and report_id is not null) or (audience = 'public' and district is not null))
);
create index sandesh_messages_report_idx on public.sandesh_messages (report_id, published_at desc);

-- ----------------------------------------------------------------------------
-- Event emission (internal)
-- ----------------------------------------------------------------------------
create function public.agent_emit_event(
  p_event_type text,
  p_aggregate_type text,
  p_aggregate_id text,
  p_payload jsonb,
  p_correlation_id text,
  p_simulation_run_id uuid,
  p_idempotency_key text
)
returns bigint
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  new_id bigint;
  causation text := nullif(current_setting('abhedya.causation_action', true), '');
begin
  insert into public.agent_events (
    event_type, aggregate_type, aggregate_id, payload, correlation_id,
    causation_action_id, simulation_run_id, idempotency_key
  ) values (
    p_event_type, p_aggregate_type, p_aggregate_id, coalesce(p_payload, '{}'::jsonb), p_correlation_id,
    causation::uuid, p_simulation_run_id, p_idempotency_key
  )
  on conflict (idempotency_key) do nothing
  returning id into new_id;

  if new_id is not null then
    -- The orchestrator: route the event to every subscribed agent, in this transaction.
    insert into public.agent_tasks (agent, event_id, correlation_id, simulation_run_id)
    select route.agent, new_id, p_correlation_id, p_simulation_run_id
    from public.agent_routes as route
    where route.event_type = p_event_type;
  end if;
  return new_id;
end;
$$;

create function public.agent_on_sanket_report() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.origin_kind <> 'user_submission' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    perform public.agent_emit_event('incident.reported', 'incident', new.id,
      pg_catalog.jsonb_build_object('reportId', new.id, 'category', new.category, 'urgency', new.urgency,
        'district', new.district, 'simulated', new.simulation_run_id is not null),
      new.id, new.simulation_run_id, 'incident.reported:' || new.id);
  elsif new.verification_status = 'verified' and old.verification_status is distinct from 'verified' then
    perform public.agent_emit_event('incident.verified', 'incident', new.id,
      pg_catalog.jsonb_build_object('reportId', new.id, 'simulated', new.simulation_run_id is not null),
      new.id, new.simulation_run_id, 'incident.verified:' || new.id || ':' || coalesce(new.verified_at::text, ''));
  end if;
  return null;
end;
$$;
create trigger agent_events_sanket_reports
  after insert or update of verification_status on public.sanket_reports
  for each row execute function public.agent_on_sanket_report();

create function public.agent_on_medha_analysis() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  sim uuid;
begin
  select simulation_run_id into sim from public.sanket_reports where id = new.report_id;
  perform public.agent_emit_event('incident.assessed', 'incident', new.report_id,
    pg_catalog.jsonb_build_object('reportId', new.report_id, 'priority', new.suggested_priority,
      'score', new.score, 'confidence', new.confidence, 'algorithmVersion', new.algorithm_version),
    new.report_id, sim, 'incident.assessed:' || new.report_id || ':' || new.assessed_at::text);
  return null;
end;
$$;
create trigger agent_events_medha_analysis
  after insert or update on public.medha_incident_analysis
  for each row execute function public.agent_on_medha_analysis();

create function public.agent_on_dispatch_order() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  sim uuid;
  event_type text;
begin
  select simulation_run_id into sim from public.sanket_reports where id = new.incident_id;
  if tg_op = 'INSERT' then
    event_type := 'dispatch.committed';
  elsif new.status is distinct from old.status then
    event_type := case new.status
      when 'resolved' then 'dispatch.resolved'
      when 'reassigned' then 'dispatch.reassigned'
      else 'dispatch.stage_changed' end;
  else
    return null;
  end if;
  perform public.agent_emit_event(event_type, 'incident', new.incident_id,
    pg_catalog.jsonb_build_object('orderId', new.id, 'incidentId', new.incident_id, 'unitId', new.unit_id,
      'unitName', new.unit_name, 'status', new.status, 'priority', new.priority),
    new.incident_id, sim, event_type || ':' || new.id || ':' || new.status || ':' || new.updated_at::text);
  return null;
end;
$$;
create trigger agent_events_dispatch_orders
  after insert or update of status on public.sena_dispatch_orders
  for each row execute function public.agent_on_dispatch_order();

create function public.agent_on_niriksha() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_table_name = 'niriksha_observations' then
    perform public.agent_emit_event('observation.recorded', 'observation', new.id::text,
      pg_catalog.jsonb_build_object('observationId', new.id, 'district', new.district, 'source', new.source),
      new.id::text, new.simulation_run_id, 'observation.recorded:' || new.id);
  else
    perform public.agent_emit_event('risk.assessed', 'risk', new.id::text,
      pg_catalog.jsonb_build_object('riskId', new.id, 'observationId', new.observation_id,
        'district', new.district, 'level', new.level, 'score', new.score),
      new.observation_id::text, new.simulation_run_id, 'risk.assessed:' || new.id);
  end if;
  return null;
end;
$$;
create trigger agent_events_niriksha_observations
  after insert on public.niriksha_observations
  for each row execute function public.agent_on_niriksha();
create trigger agent_events_niriksha_risks
  after insert on public.niriksha_risk_assessments
  for each row execute function public.agent_on_niriksha();

-- ----------------------------------------------------------------------------
-- Executor helpers (internal)
-- ----------------------------------------------------------------------------
create function public.agent_mode_rank(p_mode text) returns integer
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select case p_mode when 'automatic' then 0 when 'supervised' then 1 when 'escalation' then 2 else 3 end
$$;

create function public.agent_haversine_km(lat1 double precision, lon1 double precision,
  lat2 double precision, lon2 double precision) returns double precision
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select 2 * 6371 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lon2 - lon1) / 2), 2)))
$$;

-- Returns the simulation run of the entity an action targets, and whether it exists.
create function public.agent_action_scope(p_action_type text, p_target_id text, p_args jsonb)
returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  sim uuid;
  found_target boolean;
begin
  if p_action_type = 'niriksha.record_risk' then
    select true, simulation_run_id into found_target, sim
    from public.niriksha_observations where id::text = p_target_id;
  elsif p_action_type = 'sandesh.public_alert' then
    select true, simulation_run_id into found_target, sim
    from public.niriksha_risk_assessments where id::text = p_target_id;
  else
    select true, simulation_run_id into found_target, sim
    from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
  end if;
  return pg_catalog.jsonb_build_object('found', coalesce(found_target, false), 'simulationRunId', sim);
end;
$$;

create function public.agent_guard(p_name text, p_passed boolean, p_detail jsonb default '{}'::jsonb)
returns jsonb
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select pg_catalog.jsonb_build_object(
    'guard', p_name,
    'result', case when p_passed is null then 'uncertain' when p_passed then 'pass' else 'fail' end,
    'detail', coalesce(p_detail, '{}'::jsonb))
$$;

-- Deterministic guards for each action type. Never trusts numbers from the agent
-- when the database can compute them.
create function public.agent_check_guards(
  p_action_type text,
  p_target_id text,
  p_args jsonb,
  p_guards jsonb
)
returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  checks jsonb := '[]'::jsonb;
  report_row public.sanket_reports%rowtype;
  unit_row public.sena_response_units%rowtype;
  obs_row public.niriksha_observations%rowtype;
  risk_row public.niriksha_risk_assessments%rowtype;
  analysis_row public.medha_incident_analysis%rowtype;
  distance double precision;
  body text := pg_catalog.btrim(coalesce(p_args ->> 'body', ''));
  ref text;
  levels text[] := array['low', 'moderate', 'high', 'severe'];
begin
  if p_action_type = 'niriksha.record_risk' then
    select * into obs_row from public.niriksha_observations where id::text = p_target_id;
    checks := checks || public.agent_guard('observation_exists', found);
    checks := checks || public.agent_guard('level_valid', (p_args ->> 'level') = any(levels));
    checks := checks || public.agent_guard('score_valid',
      (p_args ->> 'score') ~ '^[0-9]{1,3}$' and (p_args ->> 'score')::integer between 0 and 100);
    checks := checks || public.agent_guard('observation_fresh',
      obs_row.observed_at >= pg_catalog.now() - pg_catalog.make_interval(
        mins => coalesce((p_guards ->> 'max_observation_age_minutes')::integer, 180)),
      pg_catalog.jsonb_build_object('observedAt', obs_row.observed_at));

  elsif p_action_type in ('tatpar.assess_incident', 'tatpar.verify_incident', 'raksha.dispatch_unit', 'sandesh.citizen_update') then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('incident_exists', found);
    checks := checks || public.agent_guard('incident_open', report_row.status not in ('resolved', 'closed') or p_action_type = 'sandesh.citizen_update',
      pg_catalog.jsonb_build_object('status', report_row.status));

    if p_action_type = 'tatpar.verify_incident' then
      select * into analysis_row from public.medha_incident_analysis where report_id = p_target_id;
      checks := checks || public.agent_guard('not_yet_verified', report_row.verification_status = 'unverified',
        pg_catalog.jsonb_build_object('verificationStatus', report_row.verification_status));
      checks := checks || public.agent_guard('assessment_exists', analysis_row.report_id is not null);
      checks := checks || public.agent_guard('assessment_confident',
        case when analysis_row.report_id is null then null
          else analysis_row.confidence >= coalesce((p_guards ->> 'min_confidence')::numeric, 0.6) end,
        pg_catalog.jsonb_build_object('confidence', analysis_row.confidence,
          'minimum', coalesce((p_guards ->> 'min_confidence')::numeric, 0.6)));
    elsif p_action_type = 'raksha.dispatch_unit' then
      checks := checks || public.agent_guard('incident_verified', report_row.verification_status = 'verified');
      checks := checks || public.agent_guard('no_active_order', not exists (
        select 1 from public.sena_dispatch_orders
        where incident_id = p_target_id and status not in ('resolved', 'reassigned')));
      if coalesce(p_args ->> 'unitId', '') = '' then
        checks := checks || public.agent_guard('suitable_unit_found', false,
          pg_catalog.jsonb_build_object('reason', coalesce(p_args ->> 'noUnitReason', 'No unit proposed')));
      else
        select * into unit_row from public.sena_response_units where id = p_args ->> 'unitId';
        checks := checks || public.agent_guard('unit_exists', found);
        checks := checks || public.agent_guard('unit_available',
          unit_row.status = 'available' and unit_row.assigned_incident_id is null,
          pg_catalog.jsonb_build_object('unitStatus', unit_row.status));
        checks := checks || public.agent_guard('same_simulation_scope',
          unit_row.id is not null and unit_row.simulation_run_id is not distinct from report_row.simulation_run_id);
        if report_row.latitude is null or (unit_row.current_location ->> 'latitude') is null then
          distance := null;
        else
          distance := public.agent_haversine_km(report_row.latitude, report_row.longitude,
            (unit_row.current_location ->> 'latitude')::double precision,
            (unit_row.current_location ->> 'longitude')::double precision);
        end if;
        checks := checks || public.agent_guard('within_range',
          case when distance is null then null
            else distance <= coalesce((p_guards ->> 'max_distance_km')::numeric, 80) end,
          pg_catalog.jsonb_build_object('distanceKm', round(distance::numeric, 1),
            'maximumKm', coalesce((p_guards ->> 'max_distance_km')::numeric, 80)));
        checks := checks || public.agent_guard('capability_match',
          case when pg_catalog.jsonb_typeof(p_args -> 'requiredCapabilities') <> 'array'
                 or pg_catalog.jsonb_array_length(p_args -> 'requiredCapabilities') = 0 then true
            else exists (
              select 1 from pg_catalog.jsonb_array_elements_text(p_args -> 'requiredCapabilities') as req(cap)
              where req.cap = any(unit_row.capabilities)) end,
          pg_catalog.jsonb_build_object('required', p_args -> 'requiredCapabilities', 'unit', unit_row.capabilities));
      end if;
    elsif p_action_type = 'sandesh.citizen_update' then
      checks := checks || public.agent_guard('body_length',
        length(body) between 1 and coalesce((p_guards ->> 'max_length')::integer, 600));
      checks := checks || public.agent_guard('mentions_incident', pg_catalog.strpos(body, p_target_id) > 0);
    end if;

  elsif p_action_type = 'sandesh.public_alert' then
    select * into risk_row from public.niriksha_risk_assessments where id::text = p_target_id;
    checks := checks || public.agent_guard('risk_exists', found);
    checks := checks || public.agent_guard('risk_level_meets_threshold',
      array_position(levels, risk_row.level) >= array_position(levels, coalesce(p_guards ->> 'min_level', 'high')),
      pg_catalog.jsonb_build_object('level', risk_row.level));
    checks := checks || public.agent_guard('body_length',
      length(body) between 1 and coalesce((p_guards ->> 'max_length')::integer, 600));
    checks := checks || public.agent_guard('mentions_district',
      risk_row.district is not null and pg_catalog.strpos(lower(body), lower(risk_row.district)) > 0);
  end if;

  if p_action_type like 'sandesh.%' then
    checks := checks || public.agent_guard('facts_referenced',
      pg_catalog.jsonb_typeof(p_args -> 'factRefs') = 'array' and pg_catalog.jsonb_array_length(p_args -> 'factRefs') > 0
      and not exists (
        select 1 from pg_catalog.jsonb_array_elements_text(p_args -> 'factRefs') as f(ref)
        where f.ref !~ '^[0-9]{1,18}$' or not exists (select 1 from public.agent_events e where e.id = f.ref::bigint)));
  end if;
  return checks;
end;
$$;

-- Runs an action through the matching core function. Internal; called by the
-- executor (as the agent) or by agent_decide_action (as the approving human).
create function public.agent_run_action(
  p_action_id uuid,
  p_actor uuid,
  p_actor_kind text,
  p_actor_label text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, pg_temp
as $$
declare
  action_row public.agent_actions%rowtype;
  run_out jsonb;
  new_id uuid;
begin
  select * into action_row from public.agent_actions where id = p_action_id for update;
  perform pg_catalog.set_config('abhedya.causation_action', p_action_id::text, true);
  begin
    case action_row.action_type
      when 'niriksha.record_risk' then
        insert into public.niriksha_risk_assessments
          (observation_id, district, level, score, reasons, algorithm_version, simulation_run_id, action_id)
        select obs.id, obs.district, action_row.args ->> 'level', (action_row.args ->> 'score')::integer,
          coalesce(action_row.args -> 'reasons', '[]'::jsonb),
          coalesce(action_row.args ->> 'algorithmVersion', 'niriksha-thresholds-1'),
          obs.simulation_run_id, action_row.id
        from public.niriksha_observations obs where obs.id::text = action_row.target_id
        returning id into new_id;
        run_out := pg_catalog.jsonb_build_object('ok', true, 'riskId', new_id);
      when 'tatpar.assess_incident' then
        run_out := pg_catalog.jsonb_build_object('ok', true, 'assessment', public.medha_assess_core(action_row.target_id));
      when 'tatpar.verify_incident' then
        perform public.medha_review_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id, 'verified',
          coalesce(nullif(action_row.args ->> 'note', ''), 'Verified by ' || p_actor_label));
        run_out := pg_catalog.jsonb_build_object('ok', true);
      when 'raksha.dispatch_unit' then
        run_out := public.sena_commit_assignment_core(p_actor, p_actor_kind, p_actor_label,
          action_row.target_id, action_row.args ->> 'unitId', action_row.args ->> 'priority',
          action_row.args ->> 'missionBrief');
      when 'sandesh.citizen_update', 'sandesh.public_alert' then
        insert into public.sandesh_messages
          (audience, report_id, district, language, body, fact_refs, composed_by, simulation_run_id, action_id)
        values (
          case when action_row.action_type = 'sandesh.citizen_update' then 'citizen' else 'public' end,
          case when action_row.action_type = 'sandesh.citizen_update' then action_row.target_id end,
          case when action_row.action_type = 'sandesh.public_alert' then
            (select district from public.niriksha_risk_assessments where id::text = action_row.target_id) end,
          coalesce(action_row.args ->> 'language', 'en'),
          pg_catalog.btrim(action_row.args ->> 'body'),
          action_row.args -> 'factRefs',
          coalesce(action_row.args ->> 'composedBy', 'template'),
          action_row.simulation_run_id, action_row.id)
        returning id into new_id;
        run_out := pg_catalog.jsonb_build_object('ok', true, 'messageId', new_id);
      else
        run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'unknown_action_type');
    end case;
  exception when others then
    run_out := pg_catalog.jsonb_build_object('ok', false, 'code', 'execution_error', 'message', sqlerrm);
  end;
  perform pg_catalog.set_config('abhedya.causation_action', '', true);

  update public.agent_actions
  set status = case when (run_out ->> 'ok')::boolean then 'executed' else 'failed' end,
      result = case when (run_out ->> 'ok')::boolean then run_out end,
      error = case when (run_out ->> 'ok')::boolean then null else run_out end,
      executed_by_kind = p_actor_kind,
      updated_at = pg_catalog.now()
  where id = p_action_id;

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_actor, p_actor_kind, p_actor_label,
    'agent_action_' || case when (run_out ->> 'ok')::boolean then 'executed' else 'failed' end,
    'agent_action', p_action_id::text,
    pg_catalog.jsonb_build_object('action_type', action_row.action_type, 'target_id', action_row.target_id,
      'simulated', action_row.simulated, 'result', run_out));
  return run_out;
end;
$$;

-- ----------------------------------------------------------------------------
-- The executor: the single place execution policies are applied.
-- ----------------------------------------------------------------------------
create function public.agent_propose_action(
  p_task_id bigint,
  p_agent text,
  p_action_type text,
  p_target_id text,
  p_args jsonb,
  p_rationale text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  policy public.execution_policies%rowtype;
  registry public.agent_registry%rowtype;
  controls public.autonomy_controls%rowtype;
  existing public.agent_actions%rowtype;
  scope jsonb;
  sim uuid;
  is_simulated boolean;
  policy_mode text;
  resolved text;
  checks jsonb;
  guards_failed boolean;
  guards_uncertain boolean;
  action_id uuid;
  task_correlation text;
  outcome text;
  run_result jsonb;
begin
  if coalesce(pg_catalog.btrim(p_idempotency_key), '') = '' or length(p_idempotency_key) > 300 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'idempotency key required');
  end if;
  select * into existing from public.agent_actions where idempotency_key = p_idempotency_key;
  if found then
    return pg_catalog.jsonb_build_object('ok', true, 'duplicate', true, 'actionId', existing.id,
      'status', existing.status, 'mode', existing.resolved_mode, 'result', existing.result, 'error', existing.error);
  end if;

  select * into policy from public.execution_policies where action_type = p_action_type;
  if not found or policy.agent <> p_agent then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'action_not_permitted',
      'message', p_agent || ' may not propose ' || p_action_type);
  end if;
  if p_args is null or pg_catalog.jsonb_typeof(p_args) <> 'object' or coalesce(p_target_id, '') = '' then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'target and object args required');
  end if;

  scope := public.agent_action_scope(p_action_type, p_target_id, p_args);
  if not (scope ->> 'found')::boolean then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'target_not_found', 'targetId', p_target_id);
  end if;
  sim := (scope ->> 'simulationRunId')::uuid;
  is_simulated := sim is not null;

  select * into registry from public.agent_registry where agent = p_agent;
  select * into controls from public.autonomy_controls where id;
  policy_mode := case when is_simulated then policy.mode_simulated else policy.mode_real end;

  -- Strictest of: action policy, global cap, agent enabled flag.
  resolved := policy_mode;
  if public.agent_mode_rank(controls.global_mode_cap) > public.agent_mode_rank(resolved) then
    resolved := controls.global_mode_cap;
  end if;
  if not registry.enabled then
    resolved := 'shadow';
  end if;

  checks := public.agent_check_guards(p_action_type, p_target_id, p_args, policy.guards);
  guards_failed := exists (select 1 from pg_catalog.jsonb_array_elements(checks) c where c ->> 'result' = 'fail');
  guards_uncertain := exists (select 1 from pg_catalog.jsonb_array_elements(checks) c where c ->> 'result' = 'uncertain');

  outcome := case
    when resolved = 'shadow' then 'shadowed'
    when resolved = 'escalation' or guards_failed or guards_uncertain then 'escalated'
    when resolved = 'supervised' then 'awaiting_approval'
    else 'execute' end;

  select correlation_id into task_correlation from public.agent_tasks where id = p_task_id;

  insert into public.agent_actions (
    task_id, agent, action_type, target_id, args, rationale, idempotency_key, simulated, simulation_run_id,
    correlation_id, resolved_mode, mode_inputs, guard_results, status
  ) values (
    p_task_id, p_agent, p_action_type, p_target_id, p_args, left(p_rationale, 2000), p_idempotency_key,
    is_simulated, sim, coalesce(task_correlation, p_target_id), resolved,
    pg_catalog.jsonb_build_object('policy', policy_mode, 'globalCap', controls.global_mode_cap,
      'agentEnabled', registry.enabled, 'simulated', is_simulated),
    checks,
    case when outcome = 'execute' then 'awaiting_approval' else outcome end
  )
  returning id into action_id;

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (null, 'agent', p_agent, 'agent_action_proposed', 'agent_action', action_id::text,
    pg_catalog.jsonb_build_object('action_type', p_action_type, 'target_id', p_target_id,
      'mode', resolved, 'outcome', outcome, 'simulated', is_simulated));

  if outcome = 'execute' then
    run_result := public.agent_run_action(action_id, null, 'agent', p_agent || ' agent');
  elsif outcome in ('escalated', 'awaiting_approval') then
    perform public.agent_emit_event('action.' || outcome, 'agent_action', action_id::text,
      pg_catalog.jsonb_build_object('actionId', action_id, 'actionType', p_action_type, 'targetId', p_target_id),
      coalesce(task_correlation, p_target_id), sim, 'action.' || outcome || ':' || action_id);
  end if;

  select * into existing from public.agent_actions where id = action_id;
  return pg_catalog.jsonb_build_object('ok', true, 'duplicate', false, 'actionId', action_id,
    'status', existing.status, 'mode', resolved, 'guards', checks, 'result', existing.result, 'error', existing.error);
end;
$$;

-- ----------------------------------------------------------------------------
-- Human decisions and emergency overrides (authenticated)
-- ----------------------------------------------------------------------------
create function public.agent_decide_action(
  p_action_id uuid,
  p_decision text,
  p_reason text,
  p_args_patch jsonb default null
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
  action_row public.agent_actions%rowtype;
  policy public.execution_policies%rowtype;
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  run_result jsonb;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated');
  end if;
  select * into action_row from public.agent_actions where id = p_action_id for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'action_not_found');
  end if;
  select * into policy from public.execution_policies where action_type = action_row.action_type;
  if not (public.has_active_role(policy.approver_role) or public.has_active_role('admin')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'This action needs an active ' || policy.approver_role || ' or admin.');
  end if;
  if p_decision not in ('approve', 'reject') or length(reason) < 5 or length(reason) > 1000 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'decision must be approve or reject, with a reason of 5 to 1000 characters.');
  end if;
  if action_row.status not in ('awaiting_approval', 'escalated') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'action_not_pending', 'status', action_row.status);
  end if;
  if p_args_patch is not null and (pg_catalog.jsonb_typeof(p_args_patch) <> 'object'
     or exists (select 1 from pg_catalog.jsonb_object_keys(p_args_patch) k where k not in ('unitId', 'priority', 'missionBrief', 'body'))) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'Only unitId, priority, missionBrief and body may be changed.');
  end if;

  select coalesce(display_name, 'Operator') into actor_label from public.user_profiles where id = actor;
  update public.agent_actions
  set decided_by = actor, decided_at = pg_catalog.now(), decision_reason = reason,
      args = case when p_args_patch is null then args else args || p_args_patch end,
      status = case when p_decision = 'reject' then 'rejected' else status end,
      updated_at = pg_catalog.now()
  where id = p_action_id;

  if p_decision = 'reject' then
    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (actor, 'human', actor_label, 'agent_action_rejected', 'agent_action', p_action_id::text,
      pg_catalog.jsonb_build_object('reason', reason));
    return pg_catalog.jsonb_build_object('ok', true, 'status', 'rejected');
  end if;

  -- Approved: execute with the approving human as the actor. Core functions
  -- re-check every invariant, so an approval cannot force an invalid change.
  run_result := public.agent_run_action(p_action_id, actor, 'human', actor_label);
  return pg_catalog.jsonb_build_object('ok', (run_result ->> 'ok')::boolean,
    'status', (select status from public.agent_actions where id = p_action_id), 'result', run_result);
end;
$$;

create function public.cancel_agent_action(p_action_id uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  updated integer;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if length(pg_catalog.btrim(coalesce(p_reason, ''))) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'reason required');
  end if;
  update public.agent_actions
  set status = 'cancelled', decided_by = auth.uid(), decided_at = pg_catalog.now(),
      decision_reason = pg_catalog.btrim(p_reason), updated_at = pg_catalog.now()
  where id = p_action_id and status in ('awaiting_approval', 'escalated');
  get diagnostics updated = row_count;
  if updated = 0 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'action_not_pending');
  end if;
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'agent_action_cancelled', 'agent_action', p_action_id::text,
    pg_catalog.jsonb_build_object('reason', pg_catalog.btrim(p_reason)));
  return pg_catalog.jsonb_build_object('ok', true, 'status', 'cancelled');
end;
$$;

create function public.set_autonomy_cap(p_mode text, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  previous text;
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Admin access required.');
  end if;
  if p_mode not in ('shadow', 'supervised', 'automatic') or length(pg_catalog.btrim(coalesce(p_reason, ''))) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'mode must be shadow, supervised or automatic, with a reason.');
  end if;
  select global_mode_cap into previous from public.autonomy_controls where id for update;
  update public.autonomy_controls
  set global_mode_cap = p_mode, reason = pg_catalog.btrim(p_reason), set_by = auth.uid(), set_at = pg_catalog.now()
  where id;
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'autonomy_cap_changed', 'autonomy_controls', 'global',
    pg_catalog.jsonb_build_object('from', previous, 'to', p_mode, 'reason', pg_catalog.btrim(p_reason)));
  return pg_catalog.jsonb_build_object('ok', true, 'globalModeCap', p_mode);
end;
$$;

create function public.set_agent_enabled(p_agent text, p_enabled boolean, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Admin access required.');
  end if;
  if p_enabled is null or length(pg_catalog.btrim(coalesce(p_reason, ''))) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'enabled flag and reason required');
  end if;
  update public.agent_registry set enabled = p_enabled, updated_at = pg_catalog.now() where agent = p_agent;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'agent_not_found');
  end if;
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'agent_enabled_changed', 'agent', p_agent,
    pg_catalog.jsonb_build_object('enabled', p_enabled, 'reason', pg_catalog.btrim(p_reason)));
  return pg_catalog.jsonb_build_object('ok', true, 'agent', p_agent, 'enabled', p_enabled);
end;
$$;

create function public.set_execution_policy(p_action_type text, p_mode_real text, p_mode_simulated text, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  previous public.execution_policies%rowtype;
  modes text[] := array['shadow', 'supervised', 'automatic', 'escalation'];
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Admin access required.');
  end if;
  if not (p_mode_real = any(modes)) or not (p_mode_simulated = any(modes))
     or length(pg_catalog.btrim(coalesce(p_reason, ''))) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'valid modes and a reason are required');
  end if;
  select * into previous from public.execution_policies where action_type = p_action_type for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'policy_not_found');
  end if;
  update public.execution_policies
  set mode_real = p_mode_real, mode_simulated = p_mode_simulated, updated_by = auth.uid(), updated_at = pg_catalog.now()
  where action_type = p_action_type;
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'execution_policy_changed', 'execution_policy', p_action_type,
    pg_catalog.jsonb_build_object('from', pg_catalog.jsonb_build_object('real', previous.mode_real, 'simulated', previous.mode_simulated),
      'to', pg_catalog.jsonb_build_object('real', p_mode_real, 'simulated', p_mode_simulated), 'reason', pg_catalog.btrim(p_reason)));
  return pg_catalog.jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- Worker API (service role only): claim, complete, fail, heartbeat, context.
-- ----------------------------------------------------------------------------
create function public.agent_claim_tasks(p_worker text, p_agents text[], p_limit integer default 10, p_lease_seconds integer default 60)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  claimed jsonb;
begin
  -- Expired leases on the last attempt become dead instead of running again.
  update public.agent_tasks
  set status = 'dead', last_error = coalesce(last_error, 'Lease expired on final attempt'), updated_at = pg_catalog.now()
  where status = 'running' and lease_expires_at < pg_catalog.now() and attempt >= max_attempts;

  with candidates as (
    select id from public.agent_tasks
    where agent = any(p_agents)
      and ((status = 'pending' and run_after <= pg_catalog.now())
        or (status = 'running' and lease_expires_at < pg_catalog.now()))
      and attempt < max_attempts
    order by id
    limit greatest(1, least(coalesce(p_limit, 10), 100))
    for update skip locked
  ), updated as (
    update public.agent_tasks as task
    set status = 'running', attempt = task.attempt + 1, lease_owner = p_worker,
        lease_expires_at = pg_catalog.now() + pg_catalog.make_interval(secs => greatest(5, least(coalesce(p_lease_seconds, 60), 600))),
        updated_at = pg_catalog.now()
    from candidates
    where task.id = candidates.id
    returning task.*
  )
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'taskId', u.id, 'agent', u.agent, 'attempt', u.attempt, 'maxAttempts', u.max_attempts,
      'correlationId', u.correlation_id,
      'event', pg_catalog.jsonb_build_object('id', e.id, 'type', e.event_type, 'aggregateType', e.aggregate_type,
        'aggregateId', e.aggregate_id, 'payload', e.payload, 'simulationRunId', e.simulation_run_id,
        'createdAt', e.created_at)) order by u.id), '[]'::jsonb)
  into claimed
  from updated u join public.agent_events e on e.id = u.event_id;
  return claimed;
end;
$$;

create function public.agent_complete_task(p_task_id bigint, p_worker text, p_output jsonb)
returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.agent_tasks
  set status = 'succeeded', output = p_output, lease_owner = null, lease_expires_at = null, updated_at = pg_catalog.now()
  where id = p_task_id and status = 'running' and lease_owner = p_worker;
  return found;
end;
$$;

create function public.agent_fail_task(p_task_id bigint, p_worker text, p_error text, p_retryable boolean default true)
returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  task public.agent_tasks%rowtype;
  next_status text;
begin
  select * into task from public.agent_tasks where id = p_task_id and status = 'running' and lease_owner = p_worker for update;
  if not found then return 'not_owner'; end if;
  next_status := case when not p_retryable or task.attempt >= task.max_attempts then 'dead' else 'pending' end;
  update public.agent_tasks
  set status = next_status, last_error = left(p_error, 2000), lease_owner = null, lease_expires_at = null,
      run_after = pg_catalog.now() + pg_catalog.make_interval(secs => 5 * power(2, greatest(task.attempt - 1, 0))::integer),
      updated_at = pg_catalog.now()
  where id = p_task_id;
  if next_status = 'dead' then
    perform public.agent_emit_event('task.dead', 'agent_task', p_task_id::text,
      pg_catalog.jsonb_build_object('taskId', p_task_id, 'agent', task.agent, 'error', left(p_error, 500)),
      task.correlation_id, task.simulation_run_id, 'task.dead:' || p_task_id);
  end if;
  return next_status;
end;
$$;

create function public.agent_heartbeat(p_worker text, p_agents text[])
returns jsonb
language sql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
  update public.agent_registry
  set last_heartbeat_at = pg_catalog.now(), last_worker = p_worker
  where agent = any(p_agents);
  select pg_catalog.jsonb_object_agg(agent, enabled) from public.agent_registry;
$$;

-- Read context for agents. No reporter contact details are returned.
create function public.agent_incident_context(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object(
    'report', pg_catalog.jsonb_build_object(
      'id', r.id, 'category', r.category, 'urgency', r.urgency, 'status', r.status,
      'verificationStatus', r.verification_status, 'district', r.district, 'taluk', r.taluk,
      'locality', r.locality, 'latitude', r.latitude, 'longitude', r.longitude,
      'assistanceNeeds', pg_catalog.to_jsonb(r.assistance_needs), 'summary', r.summary,
      'simulationRunId', r.simulation_run_id, 'createdAt', r.created_at),
    'assessment', (select pg_catalog.jsonb_build_object('priority', a.suggested_priority, 'score', a.score,
        'confidence', a.confidence, 'algorithmVersion', a.algorithm_version, 'assessedAt', a.assessed_at)
      from public.medha_incident_analysis a where a.report_id = r.id),
    'priorityOverride', (select o.override_priority from public.medha_priority_overrides o
      where o.report_id = r.id order by o.created_at desc, o.id desc limit 1),
    'activeOrder', (select pg_catalog.jsonb_build_object('id', d.id, 'unitId', d.unit_id, 'unitName', d.unit_name,
        'status', d.status, 'priority', d.priority)
      from public.sena_dispatch_orders d where d.incident_id = r.id and d.status not in ('resolved', 'reassigned') limit 1),
    'latestOrder', (select pg_catalog.jsonb_build_object('id', d.id, 'unitId', d.unit_id, 'unitName', d.unit_name,
        'status', d.status, 'outcome', d.outcome)
      from public.sena_dispatch_orders d where d.incident_id = r.id and d.status <> 'reassigned'
      order by d.dispatched_at desc limit 1))
  from public.sanket_reports r
  where r.id = p_report_id and r.origin_kind = 'user_submission'
$$;

create function public.agent_candidate_units(p_report_id text)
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
   and u.status = 'available' and u.assigned_incident_id is null
  where r.id = p_report_id
$$;

create function public.agent_risk_context(p_risk_id uuid)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('id', k.id, 'district', k.district, 'level', k.level, 'score', k.score,
    'reasons', k.reasons, 'observationId', k.observation_id, 'simulationRunId', k.simulation_run_id,
    'assessedAt', k.assessed_at,
    'alreadyAlerted', exists (select 1 from public.sandesh_messages m
      where m.audience = 'public' and m.district = k.district and m.simulation_run_id is not distinct from k.simulation_run_id
        and m.published_at > pg_catalog.now() - interval '6 hours'))
  from public.niriksha_risk_assessments k where k.id = p_risk_id
$$;

create function public.agent_observation_context(p_observation_id uuid)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('id', o.id, 'source', o.source, 'district', o.district,
    'observedAt', o.observed_at, 'metrics', o.metrics, 'simulationRunId', o.simulation_run_id)
  from public.niriksha_observations o where o.id = p_observation_id
$$;

create function public.niriksha_record_observation(
  p_source text, p_district text, p_latitude double precision, p_longitude double precision,
  p_observed_at timestamptz, p_metrics jsonb, p_simulation_run_id uuid default null
)
returns uuid
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  new_id uuid;
begin
  if p_simulation_run_id is not null and not exists (
    select 1 from public.simulation_runs where id = p_simulation_run_id and status = 'running') then
    raise exception 'Simulation run % is not running', p_simulation_run_id;
  end if;
  insert into public.niriksha_observations (source, district, latitude, longitude, observed_at, metrics, simulation_run_id)
  values (p_source, p_district, p_latitude, p_longitude, p_observed_at, p_metrics, p_simulation_run_id)
  returning id into new_id;
  return new_id;
end;
$$;

-- ----------------------------------------------------------------------------
-- Simulation (service role only). Every simulated record carries its run id,
-- a [SIMULATED] / [SIM] label, and can never be combined with real records.
-- ----------------------------------------------------------------------------
create function public.sim_start_run(p_scenario text, p_started_by uuid default null)
returns uuid
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  run_id uuid;
begin
  insert into public.simulation_runs (scenario, started_by) values (p_scenario, p_started_by) returning id into run_id;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_started_by, 'system', 'Simulation', 'simulation_started', 'simulation_run', run_id::text,
    pg_catalog.jsonb_build_object('scenario', p_scenario));
  return run_id;
end;
$$;

create function public.sim_create_unit(p_run_id uuid, p_unit jsonb)
returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  unit_id text := 'UNIT-SIM-' || upper(substr(replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 10));
begin
  if not exists (select 1 from public.simulation_runs where id = p_run_id and status = 'running') then
    raise exception 'Simulation run % is not running', p_run_id;
  end if;
  insert into public.sena_response_units (id, name, agency, call_sign, leader, phone, personnel_count, status,
    capabilities, base_location, current_location, simulation_run_id)
  values (unit_id, '[SIM] ' || (p_unit ->> 'name'), p_unit ->> 'agency', coalesce(p_unit ->> 'callSign', 'SIM'),
    'Simulated leader', '+910000000000', coalesce((p_unit ->> 'personnelCount')::integer, 4), 'available',
    coalesce(array(select pg_catalog.jsonb_array_elements_text(p_unit -> 'capabilities')), '{}'),
    p_unit -> 'location', p_unit -> 'location', p_run_id);
  return unit_id;
end;
$$;

create function public.sim_create_incident(p_run_id uuid, p_owner_id uuid, p_report jsonb)
returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  report_code text;
begin
  if not exists (select 1 from public.simulation_runs where id = p_run_id and status = 'running') then
    raise exception 'Simulation run % is not running', p_run_id;
  end if;
  if not exists (select 1 from public.user_profiles where id = p_owner_id and account_status = 'active') then
    raise exception 'Simulated incidents need an active account as owner';
  end if;
  report_code := 'SNK-' || pg_catalog.to_char(pg_catalog.nextval('public.sanket_report_code_seq'::regclass), 'FM0000');
  insert into public.sanket_reports (
    id, owner_id, report_type, category, urgency, status,
    location_label, locality, taluk, district, latitude, longitude, location_source,
    assistance_needs, summary, details, provenance_source_mode, provenance_source_label,
    provenance_note, origin_kind, verification_status, simulation_run_id,
    people_affected_count, reported_injuries_count, vulnerable_people_count, people_trapped_count
  ) values (
    report_code, p_owner_id, coalesce((p_report ->> 'reportType')::public.sanket_report_type, 'sos'),
    (p_report ->> 'category')::public.sanket_category,
    coalesce((p_report ->> 'urgency')::public.sanket_urgency, 'high'), 'submitted',
    coalesce(p_report #>> '{location,label}', 'Simulated location'),
    p_report #>> '{location,locality}', p_report #>> '{location,taluk}', p_report #>> '{location,district}',
    (p_report #>> '{location,latitude}')::double precision, (p_report #>> '{location,longitude}')::double precision,
    'manual',
    coalesce(array(select pg_catalog.jsonb_array_elements_text(p_report -> 'assistanceNeeds')::public.sanket_assistance_need), '{}'),
    '[SIMULATED] ' || (p_report ->> 'summary'),
    coalesce(p_report ->> 'details', 'Simulated incident; not a real emergency.'),
    'user_submission', 'Simulation run ' || p_run_id::text,
    'SIMULATED for autonomy validation; not a real emergency.', 'user_submission', 'unverified', p_run_id,
    nullif(p_report #>> '{reportedImpacts,peopleAffected}', '')::integer,
    nullif(p_report #>> '{reportedImpacts,reportedInjuries}', '')::integer,
    nullif(p_report #>> '{reportedImpacts,vulnerablePeople}', '')::integer,
    nullif(p_report #>> '{reportedImpacts,peopleTrapped}', '')::integer
  );
  insert into public.sanket_report_contacts (report_id, reporter_name, reporter_phone, contact_preference)
  values (report_code, 'Simulated reporter', '+910000000000', 'none');
  insert into public.sanket_report_status_history (report_id, from_status, to_status, actor_id, actor_label_snapshot, note)
  values (report_code, null, 'submitted', null, 'Simulation', 'Simulated report submitted.');
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (null, 'system', 'Simulation', 'report_created', 'sanket_report', report_code,
    pg_catalog.jsonb_build_object('status', 'submitted', 'simulation_run_id', p_run_id));
  return report_code;
end;
$$;

-- The simulated field: moves simulated orders through stages and resolves them.
-- Refuses anything that is not part of the given running simulation.
create function public.sim_field_update(p_run_id uuid, p_incident_id text, p_stage text, p_note text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from public.sanket_reports where id = p_incident_id and simulation_run_id = p_run_id)
     or not exists (select 1 from public.simulation_runs where id = p_run_id and status = 'running') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_simulated',
      'message', 'The simulated field can only act on incidents of a running simulation.');
  end if;
  if p_stage = 'resolved' then
    return public.sena_resolve_dispatch_core(null, 'system', 'Simulated field unit', p_incident_id,
      coalesce(p_note, 'Simulated mission completed'), '{"rescuedCount": 0, "assistedCount": 0}'::jsonb, null);
  end if;
  return public.sena_update_dispatch_stage_core(null, 'system', 'Simulated field unit', p_incident_id, p_stage, p_note, null);
end;
$$;

create function public.sim_end_run(p_run_id uuid, p_status text default 'completed')
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.simulation_runs set status = p_status, ended_at = pg_catalog.now()
  where id = p_run_id and status = 'running';
  update public.sena_response_units set status = 'rest', updated_at = pg_catalog.now()
  where simulation_run_id = p_run_id and status = 'available';
  return pg_catalog.jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- Row level security: staff read; nobody writes directly.
-- ----------------------------------------------------------------------------
alter table public.agent_registry enable row level security;
alter table public.execution_policies enable row level security;
alter table public.autonomy_controls enable row level security;
alter table public.agent_events enable row level security;
alter table public.agent_routes enable row level security;
alter table public.agent_tasks enable row level security;
alter table public.agent_actions enable row level security;
alter table public.niriksha_observations enable row level security;
alter table public.niriksha_risk_assessments enable row level security;
alter table public.sandesh_messages enable row level security;

create policy agent_registry_staff_read on public.agent_registry for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy execution_policies_staff_read on public.execution_policies for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy autonomy_controls_staff_read on public.autonomy_controls for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy agent_events_staff_read on public.agent_events for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy agent_routes_staff_read on public.agent_routes for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy agent_tasks_staff_read on public.agent_tasks for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy agent_actions_staff_read on public.agent_actions for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
create policy niriksha_observations_read on public.niriksha_observations for select to authenticated
  using (auth.uid() is not null);
create policy niriksha_risks_read on public.niriksha_risk_assessments for select to authenticated
  using (auth.uid() is not null);
create policy sandesh_messages_read on public.sandesh_messages for select to authenticated
  using (
    public.has_active_role('helper') or public.has_active_role('admin')
    or audience = 'public'
    or exists (select 1 from public.sanket_reports r where r.id = report_id and r.owner_id = auth.uid())
  );

grant select on public.agent_registry, public.execution_policies, public.autonomy_controls, public.agent_events,
  public.agent_routes, public.agent_tasks, public.agent_actions, public.niriksha_observations,
  public.niriksha_risk_assessments, public.sandesh_messages to authenticated;
grant select, insert, update, delete on public.agent_registry, public.execution_policies, public.autonomy_controls,
  public.agent_events, public.agent_routes, public.agent_tasks, public.agent_actions, public.niriksha_observations,
  public.niriksha_risk_assessments, public.sandesh_messages, public.simulation_runs to service_role;

-- ----------------------------------------------------------------------------
-- Function ownership and grants
-- ----------------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'agent_emit_event(text,text,text,jsonb,text,uuid,text)',
    'agent_on_sanket_report()', 'agent_on_medha_analysis()', 'agent_on_dispatch_order()', 'agent_on_niriksha()',
    'agent_mode_rank(text)', 'agent_haversine_km(double precision,double precision,double precision,double precision)',
    'agent_action_scope(text,text,jsonb)', 'agent_guard(text,boolean,jsonb)', 'agent_check_guards(text,text,jsonb,jsonb)',
    'agent_run_action(uuid,uuid,text,text)'
  ] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', fn);
  end loop;

  -- Worker and simulation API: service role only.
  foreach fn in array array[
    'agent_propose_action(bigint,text,text,text,jsonb,text,text)',
    'agent_claim_tasks(text,text[],integer,integer)', 'agent_complete_task(bigint,text,jsonb)',
    'agent_fail_task(bigint,text,text,boolean)', 'agent_heartbeat(text,text[])',
    'agent_incident_context(text)', 'agent_candidate_units(text)', 'agent_risk_context(uuid)',
    'agent_observation_context(uuid)',
    'niriksha_record_observation(text,text,double precision,double precision,timestamptz,jsonb,uuid)',
    'sim_start_run(text,uuid)', 'sim_create_unit(uuid,jsonb)', 'sim_create_incident(uuid,uuid,jsonb)',
    'sim_field_update(uuid,text,text,text)', 'sim_end_run(uuid,text)'
  ] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;

  -- Human decisions and overrides: authenticated (each checks roles itself).
  foreach fn in array array[
    'agent_decide_action(uuid,text,text,jsonb)', 'cancel_agent_action(uuid,text)',
    'set_autonomy_cap(text,text)', 'set_agent_enabled(text,boolean,text)',
    'set_execution_policy(text,text,text,text)'
  ] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end;
$$;

commit;

begin;

-- Companion app contracts (victim and helper modes).
--
-- Forward-only. Adds, without changing any existing record:
--  1. Payload hashes on idempotency receipts: a key replays its first response only
--     for a byte-identical canonical request (SHA-256 of the jsonb text); any other
--     payload under the same key is refused with idempotency_key_reused.
--  2. Dataset-aware NIRIKSHA matching: a report is only compared with reports of the
--     same dataset class (live / test_fixture / simulation), so staging fixtures can
--     no longer join live incidents.
--  3. ops_submit_report: idempotent citizen report submission (and, for admins only,
--     simulated reports inside a running simulation run, used by the race check).
--  4. companion_area_context / companion_my_reports: what a citizen may see: a count
--     of other live reports nearby, the latest district weather/river reading and
--     risk, and the status of their own reports. No other citizen's details.
--  5. ops_field_update: helper field status (en_route, on_scene, rescued, blocked)
--     and remaining supplies, idempotent, under row locks taken in the same order as
--     dispatch (report, order, unit, supplies), with the active order id as a lease
--     token (stale_order) and a supplies version (stale_supplies).
--  6. ops_system_health_core + companion_service_status: the same TTL verdict for
--     everyone; citizens get only the effective mode, never worker details.

-- ---------------------------------------------------------------------------
-- 1. Receipts: payload hash and new operations
-- ---------------------------------------------------------------------------

create function public.ops_request_hash(p_request jsonb) returns text
language sql immutable
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_request::text, 'UTF8')), 'hex')
$$;

alter table public.ops_mutation_receipts add column request_hash text;
alter table public.ops_mutation_receipts drop constraint ops_mutation_receipts_operation_check;
alter table public.ops_mutation_receipts add constraint ops_mutation_receipts_operation_check
  check (operation in ('decide_action', 'dispatch', 'submit_report', 'field_update'));

create function public.ops_receipt_set_hash() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.request_hash := public.ops_request_hash(new.request);
  return new;
end;
$$;

create trigger ops_receipt_hash before insert on public.ops_mutation_receipts
  for each row execute function public.ops_receipt_set_hash();

create or replace function public.ops_receipt_lookup(p_key text, p_actor uuid, p_operation text, p_request jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  existing public.ops_mutation_receipts%rowtype;
  incoming_hash text := public.ops_request_hash(p_request);
  stored_hash text;
begin
  if p_key is null or length(pg_catalog.btrim(p_key)) < 8 or length(p_key) > 200 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input',
      'message', 'An idempotency key of 8 to 200 characters is required.');
  end if;
  -- Serialises every request that carries this key until the first one commits.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ops_receipt:' || p_key, 0));
  select * into existing from public.ops_mutation_receipts where idempotency_key = p_key;
  if not found then
    return null;
  end if;
  stored_hash := coalesce(existing.request_hash, public.ops_request_hash(existing.request));
  if existing.actor_id <> p_actor or existing.operation <> p_operation or stored_hash <> incoming_hash then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'idempotency_key_reused',
      'message', 'This idempotency key was already used for a different request.',
      'details', pg_catalog.jsonb_build_object('operation', existing.operation,
        'storedHash', left(stored_hash, 12), 'requestHash', left(incoming_hash, 12)));
  end if;
  return existing.response || pg_catalog.jsonb_build_object('replayed', true, 'requestHash', left(stored_hash, 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. NIRIKSHA matching respects the dataset class
-- ---------------------------------------------------------------------------

create or replace function public.niriksha_match_report(p_report text) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  rep public.sanket_reports%rowtype;
  th jsonb := public.niriksha_thresholds();
  per_incident jsonb := '[]'::jsonb;
  link_count integer;
  best jsonb;
  decision text;
  rep_dataset text;
begin
  select * into rep from public.sanket_reports where id = p_report and origin_kind = 'user_submission';
  if not found then
    return pg_catalog.jsonb_build_object('decision', 'none', 'reason', 'report_not_found');
  end if;
  rep_dataset := public.ops_dataset_of(rep.simulation_run_id, rep.id, rep.summary);

  with pairs as (
    select m.incident_id, m.report_id as matched_report_id,
           public.niriksha_score_pair(rep.id, m.report_id, th) as s
    from public.niriksha_incident_reports m
    join public.sanket_reports other on other.id = m.report_id
    where m.ended_at is null
      and m.report_id <> rep.id
      and other.simulation_run_id is not distinct from rep.simulation_run_id
      -- Staging fixtures, simulations and live reports never join each other's incidents.
      and public.ops_dataset_of(other.simulation_run_id, other.id, other.summary) = rep_dataset
      and abs(extract(epoch from (other.created_at - rep.created_at))) <= (th ->> 'window_hours')::numeric * 3600
      and public.niriksha_incident_accepts_reports(m.incident_id)
  ), ranked as (
    select incident_id, matched_report_id, s,
           row_number() over (partition by incident_id order by
             case s ->> 'band' when 'link' then 3 when 'review' then 2 when 'possibly_related' then 1 else 0 end desc,
             (s ->> 'score')::numeric desc, matched_report_id) as rn
    from pairs
    where s ->> 'band' <> 'distinct'
  )
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'incidentId', incident_id, 'matchedReportId', matched_report_id, 'band', s ->> 'band',
      'score', (s ->> 'score')::numeric, 'nonText', (s ->> 'nonText')::numeric, 'distanceKm', s -> 'distanceKm',
      'reasons', s -> 'reasons')
    order by (s ->> 'score')::numeric desc, incident_id), '[]'::jsonb)
  into per_incident
  from ranked where rn = 1;

  select count(*) into link_count from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'link';
  if link_count = 1 then
    decision := 'link';
    select c into best from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'link';
  elsif link_count > 1 then
    decision := 'review';   -- ambiguous: never link automatically
  elsif exists (select 1 from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'review') then
    decision := 'review';
  else
    decision := 'new';
  end if;

  return pg_catalog.jsonb_build_object(
    'decision', decision,
    'incidentId', best ->> 'incidentId',
    'matchedReportId', best ->> 'matchedReportId',
    'score', best -> 'score',
    'reasons', coalesce(best -> 'reasons', '[]'::jsonb),
    'ambiguous', link_count > 1,
    'candidates', per_incident,
    'thresholds', th,
    'dataset', rep_dataset);
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Health: one verdict, two audiences
-- ---------------------------------------------------------------------------

create function public.ops_system_health_core()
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

create or replace function public.ops_system_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  return public.ops_system_health_core();
end;
$$;

-- Citizens: whether automatic triage is running, in plain words. No agent or worker details.
create function public.companion_service_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  h jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_profiles where id = auth.uid() and account_status = 'active') then
    raise exception 'An active account is required' using errcode = '42501';
  end if;
  h := public.ops_system_health_core();
  return pg_catalog.jsonb_build_object(
    'checkedAt', h -> 'checkedAt',
    'effectiveMode', h -> 'effectiveMode',
    'automationLive', h -> 'automationLive',
    'message', case
      when (h ->> 'automationLive')::boolean then 'Reports are being sorted automatically and checked by responders.'
      when h ->> 'effectiveMode' = 'degraded' then 'Automatic sorting is slowed. Responders are reviewing reports directly.'
      else 'Automatic sorting is stopped. Responders are reviewing reports directly; your report is still recorded.' end);
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Idempotent report submission
-- ---------------------------------------------------------------------------

create function public.ops_submit_report(
  p_idempotency_key text,
  p_report jsonb,
  p_simulation_run_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  request jsonb := pg_catalog.jsonb_build_object('report', p_report, 'simulationRunId', p_simulation_run_id);
  prior jsonb;
  result jsonb;
  report_code text;
  summary text := pg_catalog.btrim(coalesce(p_report ->> 'summary', ''));
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated', 'message', 'Sign in to submit a report.');
  end if;
  if p_report is null or pg_catalog.jsonb_typeof(p_report) <> 'object' then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'The report must be a JSON object.');
  end if;
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'submit_report', request);
  if prior is not null then
    return prior;
  end if;

  if p_simulation_run_id is not null then
    if not public.has_active_role('admin') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
        'message', 'Only administrators may submit simulated reports.');
    elsif not exists (select 1 from public.simulation_runs where id = p_simulation_run_id and status = 'running') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'simulation_not_running',
        'message', 'The simulation run is not running.');
    else
      begin
        report_code := public.sim_create_incident(p_simulation_run_id, actor, p_report);
      exception when others then
        result := pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_report', 'message', sqlerrm);
      end;
    end if;
  elsif not public.has_active_role('victim') then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'Reports are submitted from citizen accounts.');
  elsif summary ~* '^\[(staging test|stg|simulated)\]'
        and not exists (select 1 from public.user_profiles where id = actor and display_name like '[STG]%') then
    -- These labels mark test records and would hide a real report from live screens.
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'reserved_label',
      'message', 'The summary starts with a label reserved for test records. Describe the situation instead.');
  else
    begin
      report_code := public.create_sanket_report(p_report);
    exception when others then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_report', 'message', sqlerrm);
    end;
  end if;

  if result is null then
    result := (select pg_catalog.jsonb_build_object('ok', true, 'reportId', r.id, 'status', r.status,
        'dataset', public.ops_dataset_of(r.simulation_run_id, r.id, r.summary), 'createdAt', r.created_at)
      from public.sanket_reports r where r.id = report_code);
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'submit_report', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. What a citizen may see
-- ---------------------------------------------------------------------------

create function public.companion_area_context(
  p_latitude double precision,
  p_longitude double precision,
  p_locality text,
  p_district text,
  p_radius_km numeric default 2,
  p_window_hours integer default 24
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  radius numeric := least(greatest(coalesce(p_radius_km, 2), 0.5), 10);
  hours integer := least(greatest(coalesce(p_window_hours, 24), 1), 72);
  nearby integer;
  weather jsonb;
  risk jsonb;
  basis text := case when p_latitude is not null and p_longitude is not null then 'distance' else 'locality' end;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_profiles where id = auth.uid() and account_status = 'active') then
    raise exception 'An active account is required' using errcode = '42501';
  end if;

  -- Other people's live reports only: a count, never their contents.
  select count(*) into nearby
  from public.sanket_reports r
  where r.origin_kind = 'user_submission'
    and r.simulation_run_id is null
    and public.ops_dataset_of(r.simulation_run_id, r.id, r.summary) = 'live'
    and r.owner_id is distinct from auth.uid()
    and r.status <> 'closed'
    and r.created_at >= pg_catalog.now() - pg_catalog.make_interval(hours => hours)
    and (
      (basis = 'distance' and r.latitude is not null and r.longitude is not null
        and public.agent_haversine_km(p_latitude, p_longitude, r.latitude, r.longitude) <= radius)
      or ((basis = 'locality' or r.latitude is null)
        and lower(r.locality) = lower(coalesce(p_locality, '')) and lower(r.district) = lower(coalesce(p_district, '')))
    );

  select pg_catalog.jsonb_build_object(
      'source', o.source, 'observedAt', o.observed_at,
      'ageMinutes', floor(extract(epoch from pg_catalog.now() - o.observed_at) / 60)::integer,
      'rainfallMm', o.metrics -> 'precipitation_mm', 'rainfall24hMm', o.metrics -> 'precipitation_24h_mm',
      'windKmh', o.metrics -> 'wind_speed_kmh', 'riverLevelM', o.metrics -> 'river_level_m',
      'riverDangerLevelM', o.metrics -> 'river_danger_level_m')
  into weather
  from public.niriksha_observations o
  where o.simulation_run_id is null and lower(o.district) = lower(coalesce(p_district, ''))
  order by o.observed_at desc
  limit 1;

  select pg_catalog.jsonb_build_object('level', a.level, 'score', a.score, 'assessedAt', a.assessed_at)
  into risk
  from public.niriksha_risk_assessments a
  where a.simulation_run_id is null and lower(a.district) = lower(coalesce(p_district, ''))
  order by a.assessed_at desc
  limit 1;

  return pg_catalog.jsonb_build_object(
    'computedAt', pg_catalog.now(), 'basis', basis, 'radiusKm', radius, 'windowHours', hours,
    'sameAreaReports', nearby, 'weather', weather, 'risk', risk);
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Field updates: tables
-- ---------------------------------------------------------------------------

create table public.sena_unit_supplies (
  unit_id text primary key references public.sena_response_units(id) on delete restrict,
  items jsonb not null default '{}'::jsonb check (pg_catalog.jsonb_typeof(items) = 'object'),
  version integer not null default 0 check (version >= 0),
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by uuid references public.user_profiles(id) on delete set null
);
comment on table public.sena_unit_supplies is
  'Remaining supplies per unit as last reported from the field. version is the optimistic lease for updates.';

create table public.ops_field_reports (
  id bigint generated by default as identity primary key,
  incident_id text not null references public.sanket_reports(id) on delete restrict,
  order_id text not null references public.sena_dispatch_orders(id) on delete restrict,
  unit_id text not null references public.sena_response_units(id) on delete restrict,
  status text not null check (status in ('en_route', 'on_scene', 'rescued', 'blocked', 'supplies')),
  note text check (note is null or length(note) <= 1000),
  rescued_count integer check (rescued_count is null or rescued_count >= 0),
  supplies jsonb check (supplies is null or pg_catalog.jsonb_typeof(supplies) = 'object'),
  actor_id uuid references public.user_profiles(id) on delete set null,
  actor_label text not null,
  idempotency_key text,
  simulation_run_id uuid references public.simulation_runs(id) on delete restrict,
  created_at timestamptz not null default pg_catalog.now()
);
create index ops_field_reports_order_idx on public.ops_field_reports (order_id, created_at desc);
create index ops_field_reports_recent_idx on public.ops_field_reports (created_at desc);
comment on table public.ops_field_reports is 'Append-only field status reports from helpers.';

create function public.ops_field_reports_append_only() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'ops_field_reports is append-only';
end;
$$;
create trigger ops_field_reports_append_only before update or delete on public.ops_field_reports
  for each row execute function public.ops_field_reports_append_only();

alter table public.sena_unit_supplies enable row level security;
alter table public.ops_field_reports enable row level security;
revoke all on public.sena_unit_supplies from public, anon, authenticated;
revoke all on public.ops_field_reports from public, anon, authenticated;
grant select on public.sena_unit_supplies, public.ops_field_reports to service_role;

create function public.ops_supply_items() returns text[]
language sql immutable
set search_path = pg_catalog, public, pg_temp
as $$
  select array['life_jackets', 'drinking_water_litres', 'food_packets', 'first_aid_kits', 'fuel_litres', 'stretchers']
$$;

-- The active order for a report: its own, else its NIRIKSHA incident's.
create function public.ops_order_for_report(p_report_id text) returns text
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select o.id from public.sena_dispatch_orders o
      where o.incident_id = p_report_id and o.status not in ('resolved', 'reassigned')
      order by o.dispatched_at desc limit 1),
    (select a.order_id from public.niriksha_incident_reports m,
       lateral public.niriksha_incident_active_order(m.incident_id) a
      where m.report_id = p_report_id and m.ended_at is null limit 1))
$$;

-- Whether the helper holds a current SANKET assignment on this report or on any
-- report of the same NIRIKSHA incident.
create function public.ops_helper_assigned(p_actor uuid, p_report_id text) returns boolean
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.sanket_report_assignments a
    where a.helper_id = p_actor and a.ended_at is null
      and (a.report_id = p_report_id or a.report_id in (
        select m2.report_id
        from public.niriksha_incident_reports m1
        join public.niriksha_incident_reports m2 on m2.incident_id = m1.incident_id and m2.ended_at is null
        where m1.report_id = p_report_id and m1.ended_at is null)))
$$;

-- Raised inside the apply step to undo partial writes and return the refusal.
-- SQLSTATE AB001 carries a jsonb result as its message.
create function public.ops_field_update_apply(
  p_actor uuid,
  p_actor_label text,
  p_is_admin boolean,
  p_idempotency_key text,
  p_incident_id text,
  p_expected_order_id text,
  p_status text,
  p_note text,
  p_rescued_count integer,
  p_supplies jsonb,
  p_expected_supplies_version integer,
  p_dataset_mode text
)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  v_status text := coalesce(p_status, case when p_supplies is not null then 'supplies' end);
  v_note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  supplies_row public.sena_unit_supplies%rowtype;
  updated_order jsonb;
  step jsonb;
  bad_key text;
  field_id bigint;
  now_at timestamptz := pg_catalog.now();
begin
  -- Validation: no locks, no writes.
  if v_status is null or v_status not in ('en_route', 'on_scene', 'rescued', 'blocked', 'supplies') then
    return public.sena_dispatch_error('invalid_input', 'status must be en_route, on_scene, rescued or blocked.');
  end if;
  if coalesce(pg_catalog.btrim(p_incident_id), '') = '' or coalesce(pg_catalog.btrim(p_expected_order_id), '') = '' then
    return public.sena_dispatch_error('invalid_input', 'incidentId and expectedOrderId are required.');
  end if;
  if v_note is not null and length(v_note) > 1000 then
    return public.sena_dispatch_error('invalid_input', 'note must be at most 1000 characters.');
  end if;
  if v_status = 'blocked' and v_note is null then
    return public.sena_dispatch_error('invalid_input', 'Say what is blocking the team.');
  end if;
  if v_status = 'rescued' and (p_rescued_count is null or p_rescued_count < 0) then
    return public.sena_dispatch_error('invalid_input', 'rescuedCount must be a non-negative whole number.');
  end if;
  if p_supplies is not null then
    if pg_catalog.jsonb_typeof(p_supplies) <> 'object' then
      return public.sena_dispatch_error('invalid_input', 'supplies must be an object of item counts.');
    end if;
    select k into bad_key from pg_catalog.jsonb_each(p_supplies) as e(k, v)
    where not (k = any (public.ops_supply_items()))
       or pg_catalog.jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric < 0
       or (v #>> '{}')::numeric > 100000 or (v #>> '{}')::numeric <> floor((v #>> '{}')::numeric)
    limit 1;
    if bad_key is not null then
      return public.sena_dispatch_error('invalid_input',
        'Unknown supply item or invalid count: ' || bad_key || '. Counts are whole numbers from 0 to 100000.',
        pg_catalog.jsonb_build_object('allowed', pg_catalog.to_jsonb(public.ops_supply_items())));
    end if;
    if p_expected_supplies_version is null then
      return public.sena_dispatch_error('invalid_input', 'expectedSuppliesVersion is required with supplies.');
    end if;
  end if;

  -- Locks, in the same order as dispatch: report, order, unit, supplies.
  select * into report_row from public.sanket_reports where id = p_incident_id for update;
  if not found then
    return public.sena_dispatch_error('incident_not_found', 'Incident not found.');
  end if;
  if not public.ops_dataset_visible(p_dataset_mode,
      public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary),
      report_row.simulation_run_id, null) then
    return public.sena_dispatch_error('dataset_mismatch', 'This incident belongs to data this screen does not act on.');
  end if;
  if not p_is_admin and not public.ops_helper_assigned(p_actor, p_incident_id) then
    return public.sena_dispatch_error('not_assigned', 'You are not assigned to this incident.');
  end if;

  select * into order_row from public.sena_dispatch_orders
  where incident_id = p_incident_id and status not in ('resolved', 'reassigned')
  for update;
  if not found then
    return public.sena_dispatch_error('no_active_dispatch', 'This incident has no active dispatch order.',
      pg_catalog.jsonb_build_object('incidentId', p_incident_id));
  end if;
  if order_row.id <> p_expected_order_id then
    return public.sena_dispatch_error('stale_order', 'The active dispatch order has changed. Reload before updating it.',
      pg_catalog.jsonb_build_object('expectedOrderId', p_expected_order_id, 'activeOrderId', order_row.id));
  end if;
  perform 1 from public.sena_response_units where id = order_row.unit_id for update;

  if p_supplies is not null then
    insert into public.sena_unit_supplies (unit_id) values (order_row.unit_id) on conflict (unit_id) do nothing;
    select * into supplies_row from public.sena_unit_supplies where unit_id = order_row.unit_id for update;
    if supplies_row.version <> p_expected_supplies_version then
      return public.sena_dispatch_error('stale_supplies',
        'Supplies were updated by someone else. Check the current counts and try again.',
        pg_catalog.jsonb_build_object('currentVersion', supplies_row.version, 'items', supplies_row.items));
    end if;
    update public.sena_unit_supplies
    set items = items || p_supplies, version = version + 1, updated_at = now_at, updated_by = p_actor
    where unit_id = order_row.unit_id
    returning * into supplies_row;
  end if;

  -- Writes. A refusal from a core function undoes the supplies write too.
  if v_status in ('en_route', 'on_scene') then
    step := public.sena_update_dispatch_stage_core(p_actor, 'human', p_actor_label, p_incident_id, v_status,
      coalesce(v_note, case v_status when 'en_route' then 'Team on the way' else 'Team on scene' end), order_row.id);
  elsif v_status = 'rescued' then
    step := public.sena_resolve_dispatch_core(p_actor, 'human', p_actor_label, p_incident_id,
      coalesce(v_note, 'Rescue completed'), pg_catalog.jsonb_build_object('rescuedCount', p_rescued_count), order_row.id);
  elsif v_status = 'blocked' then
    update public.sena_dispatch_orders
    set updated_at = now_at,
        field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
          'at', now_at, 'by', p_actor_label, 'text', 'BLOCKED: ' || v_note, 'stage', order_row.status))
    where id = order_row.id;
    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (p_actor, 'human', p_actor_label, 'sena_field_blocked', 'sena_dispatch_order', order_row.id,
      pg_catalog.jsonb_build_object('incident_id', p_incident_id, 'note', v_note));
    step := pg_catalog.jsonb_build_object('ok', true);
  else
    step := pg_catalog.jsonb_build_object('ok', true);
  end if;
  if not coalesce((step ->> 'ok')::boolean, false) then
    raise exception using errcode = 'AB001', message = step::text;
  end if;

  if p_supplies is not null then
    insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
    values (p_actor, 'human', p_actor_label, 'sena_supplies_reported', 'sena_response_unit', order_row.unit_id,
      pg_catalog.jsonb_build_object('supplies', p_supplies, 'version', supplies_row.version));
  end if;

  insert into public.ops_field_reports (incident_id, order_id, unit_id, status, note, rescued_count, supplies,
    actor_id, actor_label, idempotency_key, simulation_run_id)
  values (p_incident_id, order_row.id, order_row.unit_id, v_status, v_note,
    case when v_status = 'rescued' then p_rescued_count end, p_supplies, p_actor, p_actor_label,
    p_idempotency_key, report_row.simulation_run_id)
  returning id into field_id;

  select pg_catalog.to_jsonb(o) into updated_order from public.sena_dispatch_orders o where o.id = order_row.id;
  return pg_catalog.jsonb_build_object('ok', true, 'fieldReportId', field_id, 'status', v_status,
    'order', updated_order,
    'unitStatus', (select u.status from public.sena_response_units u where u.id = order_row.unit_id),
    'supplies', case when p_supplies is null then null
      else pg_catalog.jsonb_build_object('items', supplies_row.items, 'version', supplies_row.version) end);
end;
$$;

create function public.ops_field_update(
  p_idempotency_key text,
  p_incident_id text,
  p_expected_order_id text,
  p_status text,
  p_note text default null,
  p_rescued_count integer default null,
  p_supplies jsonb default null,
  p_expected_supplies_version integer default null,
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
  is_admin boolean;
  request jsonb;
  prior jsonb;
  result jsonb;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated', 'message', 'Authentication is required.');
  end if;
  is_admin := public.has_active_role('admin');
  if not (is_admin or public.has_active_role('helper')) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'Approved, active helper or admin access is required.');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  request := pg_catalog.jsonb_build_object('incidentId', p_incident_id, 'expectedOrderId', p_expected_order_id,
    'status', p_status, 'note', pg_catalog.btrim(coalesce(p_note, '')), 'rescuedCount', p_rescued_count,
    'supplies', p_supplies, 'expectedSuppliesVersion', p_expected_supplies_version, 'mode', p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'field_update', request);
  if prior is not null then
    return prior;
  end if;

  begin
    result := public.ops_field_update_apply(actor,
      (select coalesce(display_name, 'Field helper') from public.user_profiles where id = actor), is_admin,
      p_idempotency_key, p_incident_id, p_expected_order_id, p_status, p_note, p_rescued_count, p_supplies,
      p_expected_supplies_version, p_dataset_mode);
  exception when sqlstate 'AB001' then
    result := sqlerrm::jsonb;
  end;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'field_update', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- Reads for the companion and the operations workspace
-- ---------------------------------------------------------------------------

create function public.ops_field_status_of(p_order_id text) returns jsonb
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('status', f.status, 'note', f.note, 'at', f.created_at, 'by', f.actor_label,
    'rescuedCount', f.rescued_count)
  from public.ops_field_reports f
  where f.order_id = p_order_id and f.status <> 'supplies'
  order by f.created_at desc, f.id desc
  limit 1
$$;

-- A citizen's own reports and how the response is going. No helper names or notes.
create function public.companion_my_reports()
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
                        and o2.status = 'resolved' order by o2.updated_at desc limit 1))))
      order by r.created_at desc)
    from (select * from public.sanket_reports
          where owner_id = auth.uid() and origin_kind = 'user_submission'
          order by created_at desc limit 20) r
    left join public.niriksha_incident_reports m on m.report_id = r.id and m.ended_at is null
  ), '[]'::jsonb);
end;
$$;

-- A helper's assigned incidents (admins: every incident with an active order), in a dataset mode.
create function public.companion_my_assignments(p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  is_admin boolean;
begin
  if actor is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  is_admin := public.has_active_role('admin');

  return coalesce((
    with mine as (
      select distinct coalesce(o.incident_id, a.report_id) as order_report_id, a.report_id as assigned_report_id, o.id as order_id
      from public.sanket_report_assignments a
      left join public.sena_dispatch_orders o on o.id = public.ops_order_for_report(a.report_id)
      where a.helper_id = actor and a.ended_at is null
      union
      select o.incident_id, o.incident_id, o.id
      from public.sena_dispatch_orders o
      where is_admin and o.status not in ('resolved', 'reassigned')
    )
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', r.id, 'assignedReportId', mine.assigned_report_id,
      'incidentId', (select m.incident_id from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null),
      'summary', r.summary, 'urgency', r.urgency, 'category', r.category, 'status', r.status,
      'verification', r.verification_status, 'locality', r.locality, 'taluk', r.taluk, 'district', r.district,
      'latitude', r.latitude, 'longitude', r.longitude, 'peopleTrapped', r.people_trapped_count,
      'peopleAffected', r.people_affected_count, 'simulated', r.simulation_run_id is not null,
      'order', case when o.id is null then null else pg_catalog.jsonb_build_object(
        'id', o.id, 'status', o.status, 'priority', o.priority, 'missionBrief', o.mission_brief,
        'dispatchedAt', o.dispatched_at, 'updatedAt', o.updated_at) end,
      'unit', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'personnel', u.personnel_count) end,
      'supplies', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'items', coalesce(s.items, '{}'::jsonb), 'version', coalesce(s.version, 0), 'updatedAt', s.updated_at) end,
      'field', case when o.id is null then null else public.ops_field_status_of(o.id) end)
      order by o.id is null, r.urgency desc, r.created_at)
    from mine
    join public.sanket_reports r on r.id = mine.order_report_id
    left join public.sena_dispatch_orders o on o.id = mine.order_id
    left join public.sena_response_units u on u.id = o.unit_id
    left join public.sena_unit_supplies s on s.unit_id = u.id
    where public.ops_dataset_visible(p_dataset_mode, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary),
      r.simulation_run_id, null)
  ), '[]'::jsonb);
end;
$$;

-- The workspace's view of field activity: recent reports and current supplies.
create function public.ops_field_activity(p_limit integer default 300)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  return pg_catalog.jsonb_build_object(
    'reports', coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(f) - 'idempotency_key' order by f.created_at desc)
      from (select * from public.ops_field_reports order by created_at desc, id desc
            limit least(greatest(coalesce(p_limit, 300), 1), 1000)) f), '[]'::jsonb),
    'supplies', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'unitId', s.unit_id, 'items', s.items, 'version', s.version, 'updatedAt', s.updated_at))
      from public.sena_unit_supplies s), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

revoke all on function public.ops_request_hash(jsonb) from public, anon;
revoke all on function public.ops_receipt_set_hash() from public, anon, authenticated;
revoke all on function public.ops_system_health_core() from public, anon, authenticated;
revoke all on function public.ops_field_update_apply(uuid, text, boolean, text, text, text, text, text, integer, jsonb, integer, text)
  from public, anon, authenticated;
revoke all on function public.ops_order_for_report(text) from public, anon, authenticated;
revoke all on function public.ops_helper_assigned(uuid, text) from public, anon, authenticated;
revoke all on function public.ops_field_status_of(text) from public, anon, authenticated;
revoke all on function public.ops_field_reports_append_only() from public, anon, authenticated;
revoke all on function public.ops_supply_items() from public, anon;

revoke all on function public.companion_service_status() from public, anon;
revoke all on function public.ops_submit_report(text, jsonb, uuid) from public, anon;
revoke all on function public.companion_area_context(double precision, double precision, text, text, numeric, integer) from public, anon;
revoke all on function public.companion_my_reports() from public, anon;
revoke all on function public.companion_my_assignments(text) from public, anon;
revoke all on function public.ops_field_update(text, text, text, text, text, integer, jsonb, integer, text) from public, anon;
revoke all on function public.ops_field_activity(integer) from public, anon;

grant execute on function public.ops_request_hash(jsonb) to authenticated, service_role;
grant execute on function public.ops_supply_items() to authenticated, service_role;
grant execute on function public.companion_service_status() to authenticated;
grant execute on function public.ops_submit_report(text, jsonb, uuid) to authenticated;
grant execute on function public.companion_area_context(double precision, double precision, text, text, numeric, integer) to authenticated;
grant execute on function public.companion_my_reports() to authenticated;
grant execute on function public.companion_my_assignments(text) to authenticated;
grant execute on function public.ops_field_update(text, text, text, text, text, integer, jsonb, integer, text) to authenticated;
grant execute on function public.ops_field_activity(integer) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Race and dedup check (dev/demo): the API sets it up and tears it down with the
-- service role, behind a server flag. This lets it confirm a run is its own
-- before ending it, so it can never end another simulation.
-- ---------------------------------------------------------------------------

create function public.ops_simulation_scenario(p_run_id uuid) returns text
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select scenario from public.simulation_runs where id = p_run_id
$$;
revoke all on function public.ops_simulation_scenario(uuid) from public, anon, authenticated;
grant execute on function public.ops_simulation_scenario(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Idempotent decisions that keep the person's argument patch (approve with a
-- different unit). p_args_patch has no default, so five-argument calls still
-- resolve to the original ops_decide_action.
-- ---------------------------------------------------------------------------

create function public.ops_decide_action(
  p_idempotency_key text,
  p_action_id uuid,
  p_decision text,
  p_reason text,
  p_dataset_mode text,
  p_args_patch jsonb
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
    'reason', pg_catalog.btrim(coalesce(p_reason, '')), 'mode', p_dataset_mode, 'argsPatch', p_args_patch);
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
    result := public.agent_decide_action(p_action_id, p_decision, p_reason, p_args_patch);
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'decide_action', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;
revoke all on function public.ops_decide_action(text, uuid, text, text, text, jsonb) from public, anon;
grant execute on function public.ops_decide_action(text, uuid, text, text, text, jsonb) to authenticated;

commit;

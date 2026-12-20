-- Environmental intelligence: free, openly licensed environmental data with its kind, source
-- time, confidence and attribution, de-duplicated, and kept apart by dataset.
--
-- Why a migration is needed: niriksha_observations cannot say whether a reading was observed,
-- estimated by a model or forecast, when the source produced it, how far to trust it, or who must
-- be credited, and it stores the same model hour again on every poll. Those are requirements, so
-- the table gains nullable columns (no existing row changes: older rows read as kind unknown and
-- keep the existing behaviour) and a unique de-duplication key.
--
-- Added:
--   - niriksha_observations: kind, source_id, source_time, valid_until, confidence, dedupe_key,
--     area, attribution (all nullable);
--   - env_source_status: the last check of each external source (available, stale, unavailable,
--     requires_credentials, not_implemented), read by staff;
--   - env_record_observation(jsonb): validated, de-duplicated insert (service role);
--   - env_set_source_status(jsonb): source health (service role);
--   - env_context_near(lat, lon, radius, hours, run): nearby environmental context for the agents,
--     split into observed, model estimates, forecasts and satellite passes (service role);
--   - agent_observation_context: now also returns kind, source time, confidence and attribution;
--   - sandesh.rain_advisory: a review-only action (escalation) with its guards; agent_check_guards
--     and agent_run_action are redefined from 20270102000300 with that one branch added.
--
-- Nothing here dispatches, alerts or changes a report. Forward-only.
begin;

alter table public.niriksha_observations
  add column kind text check (kind in ('observed', 'model_estimate', 'forecast', 'satellite_pass')),
  add column source_id text check (source_id is null or length(pg_catalog.btrim(source_id)) between 1 and 80),
  add column source_time timestamptz,
  add column valid_until timestamptz,
  add column confidence numeric(3, 2) check (confidence is null or confidence between 0 and 1),
  add column dedupe_key text check (dedupe_key is null or length(dedupe_key) between 1 and 300),
  add column area jsonb check (area is null or pg_catalog.jsonb_typeof(area) = 'object'),
  add column attribution text check (attribution is null or length(attribution) <= 300);
create unique index niriksha_observations_dedupe_idx on public.niriksha_observations (dedupe_key) where dedupe_key is not null;
create index niriksha_observations_kind_idx on public.niriksha_observations (kind, observed_at desc) where kind is not null;

create table public.env_source_status (
  source_id text primary key check (length(pg_catalog.btrim(source_id)) between 1 and 80),
  label text not null check (length(label) <= 160),
  state text not null check (state in ('available', 'stale', 'unavailable', 'requires_credentials', 'not_implemented')),
  checked_at timestamptz not null default pg_catalog.now(),
  last_success_at timestamptz,
  latest_data_time timestamptz,
  message text check (message is null or length(message) <= 500),
  attribution text check (attribution is null or length(attribution) <= 300),
  licence text check (licence is null or length(licence) <= 200),
  requires text check (requires is null or length(requires) <= 200)
);
alter table public.env_source_status enable row level security;
create policy env_source_status_staff_read on public.env_source_status for select to authenticated
  using (public.has_active_role('helper') or public.has_active_role('admin'));
grant select on public.env_source_status to authenticated;

create function public.env_record_observation(p_observation jsonb)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  o jsonb := coalesce(p_observation, '{}'::jsonb);
  v_kind text := o ->> 'kind';
  v_lat double precision;
  v_lon double precision;
  v_time timestamptz;
  v_until timestamptz;
  v_conf numeric;
  v_run uuid := nullif(o ->> 'simulationRunId', '')::uuid;
  v_key text := nullif(pg_catalog.btrim(o ->> 'dedupeKey'), '');
  existing uuid;
  new_id uuid;
begin
  if v_kind is null or v_kind not in ('observed', 'model_estimate', 'forecast', 'satellite_pass') then
    raise exception using errcode = '22023', message = 'kind must be observed, model_estimate, forecast or satellite_pass';
  end if;
  if v_key is null then
    raise exception using errcode = '22023', message = 'dedupeKey is required';
  end if;
  if coalesce(pg_catalog.btrim(o ->> 'source'), '') = '' or coalesce(pg_catalog.btrim(o ->> 'sourceId'), '') = ''
     or coalesce(pg_catalog.btrim(o ->> 'district'), '') = '' then
    raise exception using errcode = '22023', message = 'source, sourceId and district are required';
  end if;
  if pg_catalog.jsonb_typeof(o -> 'metrics') is distinct from 'object' then
    raise exception using errcode = '22023', message = 'metrics must be an object';
  end if;
  begin
    v_lat := (o ->> 'latitude')::double precision;
    v_lon := (o ->> 'longitude')::double precision;
    v_time := (o ->> 'sourceTime')::timestamptz;
    v_until := nullif(o ->> 'validUntil', '')::timestamptz;
    v_conf := (o ->> 'confidence')::numeric;
  exception when others then
    raise exception using errcode = '22023', message = 'latitude, longitude, sourceTime, validUntil and confidence must be valid values';
  end;
  -- Geographic validation: a real point inside India's extent (generous box).
  if v_lat is null or v_lon is null or v_lat not between 6 and 38 or v_lon not between 68 and 98 then
    raise exception using errcode = '22023', message = 'latitude and longitude must be a point within India';
  end if;
  if v_time is null then
    raise exception using errcode = '22023', message = 'sourceTime is required';
  end if;
  if v_kind <> 'forecast' and v_time > pg_catalog.now() + interval '1 hour' then
    raise exception using errcode = '22023', message = 'An observation or estimate cannot be from the future';
  end if;
  if v_kind = 'forecast' and (v_until is null or v_until <= v_time) then
    raise exception using errcode = '22023', message = 'A forecast needs validUntil after its sourceTime';
  end if;
  if v_conf is null or v_conf < 0 or v_conf > 1 then
    raise exception using errcode = '22023', message = 'confidence must be between 0 and 1';
  end if;
  if v_run is not null and not exists (select 1 from public.simulation_runs where id = v_run and status = 'running') then
    raise exception using errcode = '22023', message = 'Simulation run is not running';
  end if;

  select id into existing from public.niriksha_observations where dedupe_key = v_key;
  if found then
    return pg_catalog.jsonb_build_object('ok', true, 'id', existing, 'duplicate', true);
  end if;
  insert into public.niriksha_observations (source, district, latitude, longitude, observed_at, metrics, simulation_run_id,
    kind, source_id, source_time, valid_until, confidence, dedupe_key, area, attribution)
  values (left(o ->> 'source', 120), o ->> 'district', v_lat, v_lon, v_time, o -> 'metrics', v_run,
    v_kind, o ->> 'sourceId', v_time, v_until, v_conf, v_key, o -> 'area', left(o ->> 'attribution', 300))
  on conflict (dedupe_key) where dedupe_key is not null do nothing
  returning id into new_id;
  if new_id is null then -- lost a race with an identical insert
    select id into existing from public.niriksha_observations where dedupe_key = v_key;
    return pg_catalog.jsonb_build_object('ok', true, 'id', existing, 'duplicate', true);
  end if;
  return pg_catalog.jsonb_build_object('ok', true, 'id', new_id, 'duplicate', false);
end;
$$;

create function public.env_set_source_status(p_status jsonb)
returns void
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  s jsonb := coalesce(p_status, '{}'::jsonb);
begin
  insert into public.env_source_status (source_id, label, state, checked_at, last_success_at, latest_data_time, message, attribution, licence, requires)
  values (s ->> 'sourceId', s ->> 'label', s ->> 'state', pg_catalog.now(),
    case when s ->> 'state' in ('available', 'stale') then pg_catalog.now() end,
    nullif(s ->> 'latestDataTime', '')::timestamptz, left(s ->> 'message', 500), s ->> 'attribution', s ->> 'licence', s ->> 'requires')
  on conflict (source_id) do update set
    label = excluded.label, state = excluded.state, checked_at = excluded.checked_at,
    last_success_at = coalesce(excluded.last_success_at, public.env_source_status.last_success_at),
    latest_data_time = coalesce(excluded.latest_data_time, public.env_source_status.latest_data_time),
    message = excluded.message, attribution = excluded.attribution, licence = excluded.licence, requires = excluded.requires;
end;
$$;

-- Environmental context around a place, for the agents. Only rows with a kind (the new feeds),
-- only from the same dataset (live, or the same simulation run).
create function public.env_context_near(
  p_latitude double precision, p_longitude double precision, p_radius_km double precision default 15,
  p_hours integer default 6, p_simulation_run_id uuid default null
)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  with near as (
    select o.*, public.agent_haversine_km(p_latitude, p_longitude, o.latitude, o.longitude) as km
    from public.niriksha_observations o
    where o.kind is not null and o.simulation_run_id is not distinct from p_simulation_run_id
      and p_latitude is not null and p_longitude is not null
  ),
  pick as (
    select * from near
    where (kind in ('observed', 'model_estimate') and km <= p_radius_km
             and source_time > pg_catalog.now() - pg_catalog.make_interval(hours => p_hours))
       or (kind = 'forecast' and km <= p_radius_km and valid_until > pg_catalog.now())
       or (kind = 'satellite_pass' and source_time > pg_catalog.now() - interval '14 days'
           and ((area ? 'bbox' and p_longitude between (area -> 'bbox' ->> 0)::double precision and (area -> 'bbox' ->> 2)::double precision
                 and p_latitude between (area -> 'bbox' ->> 1)::double precision and (area -> 'bbox' ->> 3)::double precision)
                or km <= 60))
  ),
  latest as (
    select distinct on (kind, source_id, round(latitude::numeric, 2), round(longitude::numeric, 2)) *
    from pick order by kind, source_id, round(latitude::numeric, 2), round(longitude::numeric, 2), source_time desc
  )
  select pg_catalog.jsonb_build_object(
    'observed', coalesce(pg_catalog.jsonb_agg(item order by ord) filter (where kind = 'observed'), '[]'::jsonb),
    'modelEstimates', coalesce(pg_catalog.jsonb_agg(item order by ord) filter (where kind = 'model_estimate'), '[]'::jsonb),
    'forecasts', coalesce(pg_catalog.jsonb_agg(item order by ord) filter (where kind = 'forecast'), '[]'::jsonb),
    'satellitePasses', coalesce(pg_catalog.jsonb_agg(item order by ord) filter (where kind = 'satellite_pass'), '[]'::jsonb))
  from (
    select kind, pg_catalog.jsonb_build_object('id', id, 'kind', kind, 'source', source, 'sourceId', source_id,
      'sourceTime', source_time, 'validUntil', valid_until,
      'ageMinutes', round(extract(epoch from pg_catalog.now() - source_time) / 60),
      'distanceKm', round(km::numeric, 1), 'confidence', confidence, 'metrics', metrics, 'attribution', attribution) as item,
      row_number() over (order by km nulls last, source_time desc) as ord
    from latest order by km nulls last, source_time desc limit 40
  ) x
$$;

create or replace function public.agent_observation_context(p_observation_id uuid)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select pg_catalog.jsonb_build_object('id', o.id, 'source', o.source, 'district', o.district,
    'observedAt', o.observed_at, 'metrics', o.metrics, 'simulationRunId', o.simulation_run_id,
    'kind', o.kind, 'sourceId', o.source_id, 'sourceTime', o.source_time, 'validUntil', o.valid_until,
    'confidence', o.confidence, 'attribution', o.attribution, 'latitude', o.latitude, 'longitude', o.longitude)
  from public.niriksha_observations o where o.id = p_observation_id
$$;

-- SANDESH rain advisories: drafted from model-estimate indicators for a person to review.
-- Escalation only: acknowledging it records the review; nothing is published or sent.
insert into public.execution_policies (action_type, agent, description, mode_real, mode_simulated, guards, approver_role, consequential) values
  ('sandesh.rain_advisory', 'SANDESH',
    'Draft a rain advisory from model estimates for a person to review. Never published or sent by the system.',
    'escalation', 'escalation', '{}', 'helper', false);

-- Scope (dataset) of an action, as in 20261220000500: a rain advisory belongs to its risk's dataset.
create or replace function public.agent_action_scope(p_action_type text, p_target_id text, p_args jsonb)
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
  elsif p_action_type in ('sandesh.public_alert', 'sandesh.rain_advisory') then
    select true, simulation_run_id into found_target, sim
    from public.niriksha_risk_assessments where id::text = p_target_id;
  elsif p_action_type = 'niriksha.replace_primary' then
    select true, simulation_run_id into found_target, sim
    from public.niriksha_incidents where id = p_target_id;
  else
    select true, simulation_run_id into found_target, sim
    from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
  end if;
  return pg_catalog.jsonb_build_object('found', coalesce(found_target, false), 'simulationRunId', sim);
end;
$$;

-- The guard and run functions as in 20270102000300, plus the sandesh.rain_advisory branches.
create or replace function public.agent_check_guards(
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
  inc_row public.niriksha_incidents%rowtype;
  membership public.niriksha_incident_reports%rowtype;
  distance double precision;
  body text := pg_catalog.btrim(coalesce(p_args ->> 'body', ''));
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

  elsif p_action_type = 'niriksha.consolidate_report' then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('report_exists', found);
    checks := checks || public.agent_guard('decision_valid', (p_args ->> 'decision') in ('new', 'link', 'review'),
      pg_catalog.jsonb_build_object('decision', p_args ->> 'decision'));
    if p_args ->> 'decision' = 'link' then
      checks := checks || public.agent_guard('target_incident_open',
        public.niriksha_incident_accepts_reports(p_args ->> 'incidentId'),
        pg_catalog.jsonb_build_object('incidentId', p_args ->> 'incidentId'));
    end if;

  elsif p_action_type = 'niriksha.replace_primary' then
    select * into inc_row from public.niriksha_incidents where id = p_target_id;
    checks := checks || public.agent_guard('incident_exists', found);
    checks := checks || public.agent_guard('incident_open', inc_row.status = 'open',
      pg_catalog.jsonb_build_object('status', inc_row.status));
    if coalesce((p_args ->> 'close')::boolean, false) then
      checks := checks || public.agent_guard('no_linked_replacement', not exists (
        select 1 from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = p_target_id and m.ended_at is null and m.role = 'linked'
          and r.verification_status <> 'disputed' and r.status not in ('resolved', 'closed')));
    else
      checks := checks || public.agent_guard('replacement_is_linked_member', exists (
        select 1 from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = p_target_id and m.ended_at is null and m.role = 'linked'
          and m.report_id = p_args ->> 'newReportId' and r.verification_status <> 'disputed'),
        pg_catalog.jsonb_build_object('newReportId', p_args ->> 'newReportId'));
    end if;

  elsif p_action_type in ('tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit', 'raksha.reinforce') then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('incident_exists', found);

  elsif p_action_type in ('tatpar.assess_incident', 'tatpar.verify_incident', 'raksha.dispatch_unit', 'sandesh.citizen_update') then
    select * into report_row from public.sanket_reports where id = p_target_id and origin_kind = 'user_submission';
    checks := checks || public.agent_guard('incident_exists', found);
    checks := checks || public.agent_guard('incident_open', report_row.status not in ('resolved', 'closed') or p_action_type = 'sandesh.citizen_update',
      pg_catalog.jsonb_build_object('status', report_row.status));
    select * into membership from public.niriksha_incident_reports where report_id = p_target_id and ended_at is null;

    if p_action_type = 'tatpar.verify_incident' then
      select * into analysis_row from public.medha_incident_analysis where report_id = p_target_id;
      checks := checks || public.agent_guard('incident_primary', membership.role = 'primary',
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id, 'role', membership.role));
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
      checks := checks || public.agent_guard('incident_primary', membership.role = 'primary',
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id, 'role', membership.role));
      checks := checks || public.agent_guard('no_active_order', not exists (
        select 1 from public.sena_dispatch_orders
        where incident_id = p_target_id and status not in ('resolved', 'reassigned', 'cancelled')));
      checks := checks || public.agent_guard('incident_no_active_order',
        membership.incident_id is null or not exists (
          select 1 from public.niriksha_incident_active_order(membership.incident_id)),
        pg_catalog.jsonb_build_object('incidentId', membership.incident_id));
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
      if p_args ? 'incidentId' then
        checks := checks || public.agent_guard('recipient_in_incident',
          membership.incident_id is not distinct from (p_args ->> 'incidentId'),
          pg_catalog.jsonb_build_object('incidentId', p_args ->> 'incidentId', 'activeIncidentId', membership.incident_id));
      end if;
    end if;

  elsif p_action_type = 'raksha.reassign_unit' then
    -- The order must still be the one the recommendation was made for, and the new unit free and in scope.
    checks := checks || public.agent_guard('order_unchanged', exists (
      select 1 from public.sena_dispatch_orders o where o.id = p_args ->> 'expectedOrderId' and o.incident_id = p_target_id
        and o.status not in ('resolved', 'reassigned', 'cancelled')),
      pg_catalog.jsonb_build_object('expectedOrderId', p_args ->> 'expectedOrderId'));
    checks := checks || public.agent_guard('unit_available', exists (
      select 1 from public.sena_response_units u where u.id = p_args ->> 'newUnitId' and u.status = 'available' and u.assigned_incident_id is null),
      pg_catalog.jsonb_build_object('unitId', p_args ->> 'newUnitId'));
    checks := checks || public.agent_guard('same_dataset', public.ops_unit_scope_error(p_target_id, p_args ->> 'newUnitId') is null);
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

  -- Rain advisory (review only, never published): needs a recorded model-estimate indicator.
  if p_action_type = 'sandesh.rain_advisory' then
    select * into risk_row from public.niriksha_risk_assessments where id::text = p_target_id;
    checks := checks || public.agent_guard('risk_exists', found);
    checks := checks || public.agent_guard('from_model_estimate',
      exists (select 1 from public.niriksha_observations o where o.id = risk_row.observation_id and o.kind = 'model_estimate'));
    checks := checks || public.agent_guard('body_length', length(body) between 1 and 600);
    checks := checks || public.agent_guard('states_estimate', pg_catalog.strpos(lower(body), 'estimate') > 0);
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

create or replace function public.agent_run_action(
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
      when 'niriksha.consolidate_report' then
        run_out := public.niriksha_consolidate_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
          action_row.args ->> 'decision', action_row.args ->> 'incidentId');
      when 'niriksha.replace_primary' then
        if coalesce((action_row.args ->> 'close')::boolean, false) then
          run_out := public.niriksha_close_incident_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
            coalesce(action_row.decision_reason, action_row.args ->> 'reason'));
        else
          run_out := public.niriksha_replace_primary_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id,
            action_row.args ->> 'newReportId',
            coalesce(action_row.decision_reason, '') || ' (' || coalesce(action_row.args ->> 'reason', 'primary review') || ')');
        end if;
      when 'tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit', 'raksha.reinforce', 'sandesh.rain_advisory' then
        -- A review is recorded by the decision itself; any change is made through the helper RPCs.
        run_out := pg_catalog.jsonb_build_object('ok', true, 'acknowledged', true);
      when 'tatpar.assess_incident' then
        run_out := pg_catalog.jsonb_build_object('ok', true, 'assessment', public.medha_assess_core(action_row.target_id));
      when 'tatpar.verify_incident' then
        perform public.medha_review_core(p_actor, p_actor_kind, p_actor_label, action_row.target_id, 'verified',
          coalesce(nullif(action_row.args ->> 'note', ''), 'Verified by ' || p_actor_label));
        run_out := pg_catalog.jsonb_build_object('ok', true);
      when 'raksha.reassign_unit' then
        -- Runs the human reassignment RPC inside the approving person's session (it checks their
        -- role, locks the order and both units, and records the reason).
        run_out := public.sena_reassign_unit(action_row.target_id, action_row.args ->> 'expectedOrderId',
          action_row.args ->> 'newUnitId',
          'Approved RAKSHA recommendation: ' || coalesce(action_row.args ->> 'reason', 'replacement unit'),
          action_row.args ->> 'missionBrief');
      when 'raksha.dispatch_unit' then
        run_out := public.sena_commit_assignment_core(p_actor, p_actor_kind, p_actor_label,
          action_row.target_id, action_row.args ->> 'unitId', action_row.args ->> 'priority',
          action_row.args ->> 'missionBrief');
      when 'sandesh.citizen_update', 'sandesh.public_alert' then
        insert into public.sandesh_messages
          (audience, report_id, district, language, body, fact_refs, composed_by, simulation_run_id, action_id,
           incident_id, source_event_id, logical_key)
        values (
          case when action_row.action_type = 'sandesh.citizen_update' then 'citizen' else 'public' end,
          case when action_row.action_type = 'sandesh.citizen_update' then action_row.target_id end,
          case when action_row.action_type = 'sandesh.public_alert' then
            (select district from public.niriksha_risk_assessments where id::text = action_row.target_id) end,
          coalesce(action_row.args ->> 'language', 'en'),
          pg_catalog.btrim(action_row.args ->> 'body'),
          action_row.args -> 'factRefs',
          coalesce(action_row.args ->> 'composedBy', 'template'),
          action_row.simulation_run_id, action_row.id,
          action_row.args ->> 'incidentId',
          (action_row.args -> 'factRefs' ->> 0)::bigint,
          action_row.idempotency_key)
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

alter function public.env_record_observation(jsonb) owner to postgres;
alter function public.env_set_source_status(jsonb) owner to postgres;
alter function public.env_context_near(double precision, double precision, double precision, integer, uuid) owner to postgres;
revoke all on function public.env_record_observation(jsonb) from public, anon, authenticated;
revoke all on function public.env_set_source_status(jsonb) from public, anon, authenticated;
revoke all on function public.env_context_near(double precision, double precision, double precision, integer, uuid) from public, anon, authenticated;
grant execute on function public.env_record_observation(jsonb) to service_role;
grant execute on function public.env_set_source_status(jsonb) to service_role;
grant execute on function public.env_context_near(double precision, double precision, double precision, integer, uuid) to service_role;

commit;

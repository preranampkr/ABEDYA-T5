-- RAKSHA: an honest "no suitable unit" instead of a dispatch proposal without a unit.
--
-- When no available unit in the incident's dataset has any required capability, RAKSHA no
-- longer files a raksha.dispatch_unit proposal with an empty unit. It files
-- raksha.no_suitable_unit: an escalation (a person must look) that lists every unit it
-- considered and why each was not suitable (deployed elsewhere, resting, missing capabilities).
-- Acknowledging it changes nothing; the person acts through the existing tools (cancel or
-- resolve another dispatch, bring a unit back, or dispatch a partly suitable unit by hand).
-- The citizen is told in the app that no team has been assigned yet (never that one has).
--
-- 1. Execution policy raksha.no_suitable_unit (escalation, helper, not consequential).
-- 2. agent_check_guards and agent_run_action treat it like the other review actions (from
--    their latest definitions; only the action list changes).
-- 3. agent_unit_options(report): every unit in the report's dataset and simulation scope with
--    status, assignment, capabilities and straight-line distance (service role only).
-- 4. A citizen in-app notice when the escalation is recorded (not for simulated reports).
--
-- Forward-only. No existing record changes.
begin;

insert into public.execution_policies (action_type, agent, description, mode_real, mode_simulated, guards, approver_role, consequential)
values ('raksha.no_suitable_unit', 'RAKSHA',
  'Tell a person that no available unit can serve the incident, with every unit considered and why it was not suitable.',
  'escalation', 'escalation', '{}', 'helper', false);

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

  elsif p_action_type in ('tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit') then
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
      when 'tatpar.review_incident_priority', 'raksha.review_response', 'raksha.no_suitable_unit' then
        -- A review is recorded by the decision itself; any change is made through the helper RPCs.
        run_out := pg_catalog.jsonb_build_object('ok', true, 'acknowledged', true);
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

create function public.agent_unit_options(p_report_id text)
returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'assignedIncidentId', u.assigned_incident_id,
      'capabilities', pg_catalog.to_jsonb(u.capabilities), 'personnelCount', u.personnel_count,
      'distanceKm', case when r.latitude is null or (u.current_location ->> 'latitude') is null then null
        else round(public.agent_haversine_km(r.latitude, r.longitude,
          (u.current_location ->> 'latitude')::double precision,
          (u.current_location ->> 'longitude')::double precision)::numeric, 2) end)
    order by u.id), '[]'::jsonb)
  from public.sanket_reports r
  join public.sena_response_units u
    on u.simulation_run_id is not distinct from r.simulation_run_id
   and public.ops_dataset_of(u.simulation_run_id, u.id, u.name) = public.ops_dataset_of(r.simulation_run_id, r.id, r.summary)
  where r.id = p_report_id
$$;

create function public.citizen_notify_no_unit() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.action_type = 'raksha.no_suitable_unit' and not new.simulated then
    perform public.citizen_notify(new.target_id, 'responder_update', 'No team assigned yet',
      'No rescue team is free for your report ' || new.target_id || ' yet. The response team has been alerted and is arranging help. If anyone is in danger, call 112.',
      'no_unit:' || new.id::text);
  end if;
  return null;
end;
$$;
create trigger citizen_notifications_no_unit after insert on public.agent_actions
  for each row execute function public.citizen_notify_no_unit();

alter function public.agent_unit_options(text) owner to postgres;
alter function public.citizen_notify_no_unit() owner to postgres;
revoke all on function public.agent_unit_options(text) from public, anon, authenticated;
revoke all on function public.citizen_notify_no_unit() from public, anon, authenticated;
grant execute on function public.agent_unit_options(text) to service_role;

commit;

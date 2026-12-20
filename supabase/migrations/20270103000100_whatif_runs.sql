-- What-if runs: copy the live response picture into a new simulation run, apply one change,
-- and let the real agents react to the copy.
--
-- sim_whatif_start(kind, started_by, params), service role only (the API allows administrators):
--   1. starts a simulation run (sim_start_run);
--   2. copies every live response unit (capabilities, personnel, recorded position, rest state)
--      with sim_create_unit, and every open live incident's primary report as structure only
--      (category, urgency, place, needs, counts; no citizen text, contacts or identity) with
--      sim_create_incident. A copied report is verified only if the live one is, and a live active
--      dispatch is recreated on the copies with sena_commit_assignment_core;
--   3. applies the change:
--      - new_critical_incident: a verified critical incident at a given place, or about 2 km
--        north of a chosen live incident;
--      - unit_unavailable: if the copied unit has an active order, its team reports itself blocked
--        (RAKSHA's existing review and reassignment path); otherwise the copied unit goes to rest;
--      - contradicting_report: a second report at the same place that contradicts the first
--        (nobody trapped, no injuries), for NIRIKSHA to compare;
--   4. records the copy map in simulation_runs.notes.whatif.
--
-- Everything created carries the run id and the [SIM]/[SIMULATED] labels, so the existing
-- isolation (ops_dataset_of, the AB409 unit scope trigger, citizen_notify skipping simulated
-- reports) keeps it away from live records. No live record is changed. Agents act only when the
-- worker runs, under the existing simulated execution policies and the global cap.
--
-- Forward-only. No existing record or function changes.
begin;

create function public.sim_whatif_start(p_kind text, p_started_by uuid, p_params jsonb default '{}'::jsonb)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  params jsonb := coalesce(p_params, '{}'::jsonb);
  run_id uuid;
  label text := 'What-if: ' || p_kind;
  unit_map jsonb := '{}'::jsonb;      -- live unit id -> simulated unit id
  report_map jsonb := '{}'::jsonb;    -- live primary report id -> simulated report id
  incident_map jsonb := '{}'::jsonb;  -- simulated report id -> live incident id
  injected jsonb := '{}'::jsonb;
  u record;
  i record;
  sim_unit text;
  sim_report text;
  result jsonb;
  copied_orders integer := 0;
  rested integer := 0;
  target_unit text;
  target_report text;
  order_row public.sena_dispatch_orders%rowtype;
  near public.sanket_reports%rowtype;
  lat double precision;
  lon double precision;
  note text;
begin
  if p_kind is null or p_kind not in ('new_critical_incident', 'unit_unavailable', 'contradicting_report') then
    raise exception using errcode = '22023', message = 'kind must be new_critical_incident, unit_unavailable or contradicting_report';
  end if;
  if not exists (select 1 from public.user_profiles where id = p_started_by and account_status = 'active' and role = 'admin') then
    raise exception using errcode = '42501', message = 'Only an active administrator can start a what-if run';
  end if;
  if (select count(*) from public.simulation_runs where status = 'running' and notes ? 'whatif') >= 3 then
    raise exception using errcode = 'AB410', message = 'Three what-if runs are already running. End one first.';
  end if;

  -- Check the change's target before copying anything.
  if p_kind = 'unit_unavailable' then
    target_unit := params ->> 'unitId';
    if not exists (select 1 from public.sena_response_units su
                   where su.id = target_unit and public.ops_dataset_of(su.simulation_run_id, su.id, su.name) = 'live') then
      raise exception using errcode = '22023', message = 'unitId must be a live response unit';
    end if;
  elsif p_kind = 'contradicting_report' or (p_kind = 'new_critical_incident' and params ? 'nearIncidentId') then
    select r.* into near
    from public.niriksha_incidents ni
    join public.niriksha_incident_reports m on m.id = ni.primary_membership_id
    join public.sanket_reports r on r.id = m.report_id
    where ni.id = coalesce(params ->> 'incidentId', params ->> 'nearIncidentId') and ni.status = 'open'
      and public.ops_dataset_of(r.simulation_run_id, r.id, r.summary) = 'live';
    if near.id is null then
      raise exception using errcode = '22023', message = 'incidentId must be an open live incident';
    end if;
    if near.latitude is null or near.longitude is null then
      raise exception using errcode = '22023', message = 'The chosen incident has no coordinates';
    end if;
  elsif p_kind = 'new_critical_incident' then
    if coalesce(pg_catalog.jsonb_typeof(params -> 'latitude'), '') <> 'number' or coalesce(pg_catalog.jsonb_typeof(params -> 'longitude'), '') <> 'number' then
      raise exception using errcode = '22023', message = 'new_critical_incident needs nearIncidentId, or latitude and longitude';
    end if;
  end if;

  run_id := public.sim_start_run(label, p_started_by);

  -- 1. Units: same capabilities, personnel and recorded position; resting units stay resting.
  for u in
    select su.* from public.sena_response_units su
    where public.ops_dataset_of(su.simulation_run_id, su.id, su.name) = 'live'
    order by su.id limit 200
  loop
    sim_unit := public.sim_create_unit(run_id, pg_catalog.jsonb_build_object(
      'name', u.name, 'agency', u.agency, 'callSign', u.call_sign, 'personnelCount', u.personnel_count,
      'capabilities', pg_catalog.to_jsonb(u.capabilities), 'location', coalesce(u.current_location, u.base_location)));
    unit_map := unit_map || pg_catalog.jsonb_build_object(u.id, sim_unit);
    if u.status = 'rest' then
      update public.sena_response_units set status = 'rest' where id = sim_unit;
    end if;
  end loop;

  -- 2. Open live incidents: structure only, verification state, active dispatch.
  for i in
    select ni.id as incident_id, r.*
    from public.niriksha_incidents ni
    join public.niriksha_incident_reports m on m.id = ni.primary_membership_id
    join public.sanket_reports r on r.id = m.report_id
    where ni.status = 'open' and ni.simulation_run_id is null
      and r.status not in ('resolved', 'closed')
      and public.ops_dataset_of(r.simulation_run_id, r.id, r.summary) = 'live'
    order by ni.id limit 200
  loop
    sim_report := public.sim_create_incident(run_id, p_started_by, pg_catalog.jsonb_build_object(
      'reportType', i.report_type, 'category', i.category, 'urgency', i.urgency,
      'summary', 'Copy of ' || i.incident_id || ': ' || replace(i.category::text, '_', ' ') || ' at ' || coalesce(i.locality, i.district, 'unknown place'),
      'details', 'Structure copied from ' || i.incident_id || ' for a what-if run. No citizen text, contact or identity is copied.',
      'location', pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('label', coalesce(i.locality, 'Copied location'), 'locality', i.locality,
        'taluk', i.taluk, 'district', i.district, 'latitude', i.latitude, 'longitude', i.longitude)),
      'assistanceNeeds', pg_catalog.to_jsonb(i.assistance_needs),
      'reportedImpacts', pg_catalog.jsonb_build_object('peopleAffected', i.people_affected_count, 'reportedInjuries', i.reported_injuries_count,
        'vulnerablePeople', i.vulnerable_people_count, 'peopleTrapped', i.people_trapped_count)));
    report_map := report_map || pg_catalog.jsonb_build_object(i.id, sim_report);
    incident_map := incident_map || pg_catalog.jsonb_build_object(sim_report, i.incident_id);
    if i.verification_status = 'verified' then
      perform public.medha_review_core(p_started_by, 'system', 'What-if setup', sim_report, 'verified',
        'Verification state copied from ' || i.id || ' for a what-if run');
    end if;
    select o.* into order_row from public.sena_dispatch_orders o
    where o.incident_id = i.id and o.status not in ('resolved', 'reassigned', 'cancelled')
    order by o.dispatched_at desc limit 1;
    if found and unit_map ? order_row.unit_id and i.verification_status = 'verified' then
      result := public.sena_commit_assignment_core(p_started_by, 'system', 'What-if setup', sim_report,
        unit_map ->> order_row.unit_id, order_row.priority, 'Copy of order ' || order_row.id || ' for a what-if run');
      if coalesce((result ->> 'ok')::boolean, false) then
        copied_orders := copied_orders + 1;
      end if;
    end if;
  end loop;

  -- Units busy on a live order that was not copied (for example a closed incident) are not
  -- free in the copy either: they rest, so they are never offered.
  for u in
    select su.id, su.assigned_incident_id from public.sena_response_units su
    where public.ops_dataset_of(su.simulation_run_id, su.id, su.name) = 'live'
      and (su.status = 'deployed' or su.assigned_incident_id is not null)
  loop
    sim_unit := unit_map ->> u.id;
    if sim_unit is not null and exists (select 1 from public.sena_response_units where id = sim_unit and status = 'available') then
      update public.sena_response_units set status = 'rest' where id = sim_unit;
      rested := rested + 1;
    end if;
  end loop;

  -- 3. The change.
  if p_kind = 'new_critical_incident' then
    lat := coalesce((params ->> 'latitude')::double precision, near.latitude + 0.02);
    lon := coalesce((params ->> 'longitude')::double precision, near.longitude);
    sim_report := public.sim_create_incident(run_id, p_started_by, pg_catalog.jsonb_build_object(
      'category', coalesce(params ->> 'category', 'flooding'), 'urgency', 'critical',
      'summary', 'What-if: new critical incident, ' || coalesce((params ->> 'peopleTrapped'), '6') || ' people trapped',
      'details', 'Added by a what-if run to test coverage. Not a real emergency.',
      'location', pg_catalog.jsonb_build_object('label', coalesce(params ->> 'locality', near.locality, 'What-if location'),
        'locality', coalesce(params ->> 'locality', near.locality), 'taluk', near.taluk, 'district', coalesce(near.district, params ->> 'district'),
        'latitude', lat, 'longitude', lon),
      'assistanceNeeds', coalesce(params -> 'assistanceNeeds', '["rescue", "evacuation"]'::jsonb),
      'reportedImpacts', pg_catalog.jsonb_build_object('peopleAffected', coalesce((params ->> 'peopleTrapped')::integer, 6),
        'reportedInjuries', 0, 'vulnerablePeople', 2, 'peopleTrapped', coalesce((params ->> 'peopleTrapped')::integer, 6))));
    perform public.medha_review_core(p_started_by, 'system', 'What-if setup', sim_report, 'verified',
      'Verified by the what-if setup so RAKSHA looks for a unit');
    injected := pg_catalog.jsonb_build_object('reportId', sim_report, 'latitude', lat, 'longitude', lon,
      'nearIncidentId', params ->> 'nearIncidentId');

  elsif p_kind = 'unit_unavailable' then
    sim_unit := unit_map ->> target_unit;
    select o.* into order_row from public.sena_dispatch_orders o
    where o.unit_id = sim_unit and o.status not in ('resolved', 'reassigned', 'cancelled') limit 1;
    note := coalesce(nullif(pg_catalog.btrim(params ->> 'note'), ''), 'What-if: the team cannot continue (vehicle breakdown)');
    if found then
      -- The same record a blocked field team leaves: RAKSHA reviews and recommends a replacement.
      update public.sena_dispatch_orders
      set updated_at = pg_catalog.now(),
          field_logs = coalesce(field_logs, '[]'::jsonb) || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'id', order_row.id || '-log-' || (pg_catalog.jsonb_array_length(coalesce(field_logs, '[]'::jsonb)) + 1),
            'at', pg_catalog.now(), 'by', 'What-if setup', 'text', 'BLOCKED: ' || note, 'stage', order_row.status))
      where id = order_row.id;
      insert into public.ops_field_reports (incident_id, order_id, unit_id, status, note, actor_id, actor_label, simulation_run_id)
      values (order_row.incident_id, order_row.id, sim_unit, 'blocked', note, null, 'What-if setup', run_id);
      insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
      values (p_started_by, 'system', 'What-if setup', 'sena_field_blocked', 'sena_dispatch_order', order_row.id,
        pg_catalog.jsonb_build_object('incident_id', order_row.incident_id, 'note', note, 'simulation_run_id', run_id));
      injected := pg_catalog.jsonb_build_object('unitId', sim_unit, 'liveUnitId', target_unit, 'effect', 'blocked_on_order',
        'orderId', order_row.id, 'reportId', order_row.incident_id);
    else
      update public.sena_response_units set status = 'rest', updated_at = pg_catalog.now() where id = sim_unit;
      injected := pg_catalog.jsonb_build_object('unitId', sim_unit, 'liveUnitId', target_unit, 'effect', 'withdrawn');
    end if;

  else -- contradicting_report
    target_report := report_map ->> near.id;
    sim_report := public.sim_create_incident(run_id, p_started_by, pg_catalog.jsonb_build_object(
      'category', near.category, 'urgency', 'low',
      'summary', 'Water has gone down at ' || coalesce(near.locality, 'the same place') || ', nobody is trapped now',
      'details', 'Water is ankle-deep now. Nobody is trapped and nobody is injured.',
      'location', pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('label', coalesce(near.locality, 'Same place'), 'locality', near.locality,
        'taluk', near.taluk, 'district', near.district, 'latitude', near.latitude, 'longitude', near.longitude)),
      'assistanceNeeds', '[]'::jsonb,
      'reportedImpacts', pg_catalog.jsonb_build_object('peopleAffected', 0, 'reportedInjuries', 0, 'vulnerablePeople', 0, 'peopleTrapped', 0)));
    injected := pg_catalog.jsonb_build_object('reportId', sim_report, 'contradicts', target_report,
      'liveIncidentId', coalesce(params ->> 'incidentId', params ->> 'nearIncidentId'));
  end if;

  -- 4. The copy map, for the what-if screen.
  update public.simulation_runs
  set notes = notes || pg_catalog.jsonb_build_object('whatif', pg_catalog.jsonb_build_object(
    'kind', p_kind, 'params', params, 'copiedAt', pg_catalog.now(),
    'units', unit_map, 'reports', report_map, 'incidents', incident_map,
    'copiedOrders', copied_orders, 'restedBusyUnits', rested, 'injected', injected))
  where id = run_id;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_started_by, 'human', 'What-if', 'whatif_started', 'simulation_run', run_id::text,
    pg_catalog.jsonb_build_object('kind', p_kind, 'params', params, 'units', (select count(*) from pg_catalog.jsonb_object_keys(unit_map)),
      'incidents', (select count(*) from pg_catalog.jsonb_object_keys(report_map)), 'orders', copied_orders));

  return pg_catalog.jsonb_build_object('ok', true, 'runId', run_id, 'kind', p_kind,
    'copied', pg_catalog.jsonb_build_object('units', (select count(*) from pg_catalog.jsonb_object_keys(unit_map)),
      'incidents', (select count(*) from pg_catalog.jsonb_object_keys(report_map)), 'orders', copied_orders),
    'injected', injected);
end;
$$;

-- Ends a what-if run: only what-if runs, only by an active administrator. Its units go to rest
-- (sim_end_run); its records stay, labelled, for review. Nothing is deleted.
create function public.sim_whatif_end(p_run_id uuid, p_ended_by uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from public.user_profiles where id = p_ended_by and account_status = 'active' and role = 'admin') then
    raise exception using errcode = '42501', message = 'Only an active administrator can end a what-if run';
  end if;
  if not exists (select 1 from public.simulation_runs where id = p_run_id and notes ? 'whatif') then
    raise exception using errcode = '22023', message = 'Not a what-if run';
  end if;
  if not exists (select 1 from public.simulation_runs where id = p_run_id and status = 'running') then
    return pg_catalog.jsonb_build_object('ok', true, 'alreadyEnded', true);
  end if;
  perform public.sim_end_run(p_run_id, 'completed');
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (p_ended_by, 'human', 'What-if', 'whatif_ended', 'simulation_run', p_run_id::text, '{}'::jsonb);
  return pg_catalog.jsonb_build_object('ok', true, 'alreadyEnded', false);
end;
$$;

alter function public.sim_whatif_start(text, uuid, jsonb) owner to postgres;
alter function public.sim_whatif_end(uuid, uuid) owner to postgres;
revoke all on function public.sim_whatif_end(uuid, uuid) from public, anon, authenticated;
grant execute on function public.sim_whatif_end(uuid, uuid) to service_role;
revoke all on function public.sim_whatif_start(text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.sim_whatif_start(text, uuid, jsonb) to service_role;

commit;

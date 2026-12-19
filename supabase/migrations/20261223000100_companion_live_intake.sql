-- Companion live intake: public (anonymous-session) victim reporting and responder
-- claims on the shared incident records.
--
-- 1. Anonymous identities: a Supabase anonymous session is an unverified citizen.
--    It can never hold helper or admin access or ask for it.
-- 2. Abuse protection, enforced in the database so direct PostgREST calls are
--    covered too: per-account and global rate limits for anonymous reporters,
--    length limits for every citizen report and its contact details, reserved
--    test labels refused.
-- 3. ops_submit_report answers a rate-limited request with code rate_limited and
--    stores no receipt for it, so the same request can be retried later.
-- 4. Responders: companion_open_incidents lists dispatched incidents no responder
--    holds yet; companion_claim_incident claims one atomically and idempotently.
-- 5. field.reported: every field report emits an agent event, routed to TATPAR
--    (reassessment) and RAKSHA (response review). Agents only propose; the
--    execution policies and the global autonomy cap still decide.
-- 6. ops_unverified_report_ids: which reports came from anonymous sessions, so the
--    Command Centre can label them "unverified identity".
--
-- Forward-only. No existing record is changed and no RLS policy is altered.
begin;

-- ---------------------------------------------------------------------------
-- 1. Anonymous identities
-- ---------------------------------------------------------------------------

create function public.ops_actor_is_anonymous(p_actor uuid) returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
  select coalesce((select u.is_anonymous from auth.users u where u.id = p_actor), false)
$$;

comment on function public.ops_actor_is_anonymous(uuid) is
  'True when the account is a Supabase anonymous session: an unverified citizen.';

create function public.guard_anonymous_privileges() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if new.role <> 'victim' and public.ops_actor_is_anonymous(new.id) then
    raise exception 'Anonymous sessions cannot hold helper or administrator access' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger user_profiles_anonymous_guard
  before insert or update of role on public.user_profiles
  for each row execute function public.guard_anonymous_privileges();

create function public.guard_anonymous_helper_request() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if public.ops_actor_is_anonymous(new.user_id) then
    raise exception 'Anonymous sessions cannot apply for helper access' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger helper_access_requests_anonymous_guard
  before insert on public.helper_access_requests
  for each row execute function public.guard_anonymous_helper_request();

-- ---------------------------------------------------------------------------
-- 2. Abuse protection
-- ---------------------------------------------------------------------------

-- Null when an anonymous reporter may submit now; otherwise a rate_limited refusal.
-- Verified citizen accounts are not limited here. Serialised per account so two
-- parallel requests cannot both pass the count.
create function public.ops_public_report_limit(p_actor uuid) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  recent integer;
  daily integer;
  busy integer;
begin
  if p_actor is null or not public.ops_actor_is_anonymous(p_actor) then
    return null;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('report_rate:' || p_actor::text, 0));

  select count(*) filter (where r.created_at >= pg_catalog.now() - interval '15 minutes'), count(*)
  into recent, daily
  from public.sanket_reports r
  where r.owner_id = p_actor and r.simulation_run_id is null
    and r.created_at >= pg_catalog.now() - interval '24 hours';

  if recent >= 3 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'rate_limited',
      'message', 'You have sent 3 reports in the last 15 minutes. Wait a few minutes before sending another. If anyone is in danger, call 112.',
      'details', pg_catalog.jsonb_build_object('limit', 3, 'windowMinutes', 15, 'retryAfterSeconds', 900));
  end if;
  if daily >= 10 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'rate_limited',
      'message', 'You have sent 10 reports today from this device. If anyone is in danger, call 112.',
      'details', pg_catalog.jsonb_build_object('limit', 10, 'windowMinutes', 1440, 'retryAfterSeconds', 3600));
  end if;

  select count(*) into busy
  from public.sanket_reports r
  join auth.users u on u.id = r.owner_id and u.is_anonymous
  where r.simulation_run_id is null and r.created_at >= pg_catalog.now() - interval '1 hour';
  if busy >= 300 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'rate_limited',
      'message', 'Public reporting is receiving too many reports right now. Try again shortly. If anyone is in danger, call 112.',
      'details', pg_catalog.jsonb_build_object('limit', 300, 'windowMinutes', 60, 'retryAfterSeconds', 300, 'scope', 'global'));
  end if;
  return null;
end;
$$;

-- Backstop on every citizen report insert, whichever path created it.
create function public.sanket_reports_intake_guard() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  limited jsonb;
begin
  if new.origin_kind <> 'user_submission' or new.simulation_run_id is not null or new.owner_id is null then
    return new;
  end if;
  if pg_catalog.length(new.summary) > 300 or pg_catalog.length(new.details) > 4000
     or pg_catalog.length(new.locality) > 160 then
    raise exception 'Report fields are too long (summary 300, details 4000, locality 160 characters at most)'
      using errcode = '22001';
  end if;
  if public.ops_actor_is_anonymous(new.owner_id) then
    if new.summary ~* '^\s*\[(staging test|stg|simulated)\]' then
      raise exception 'The summary starts with a label reserved for test records' using errcode = '22023';
    end if;
    limited := public.ops_public_report_limit(new.owner_id);
    if limited is not null then
      raise exception '%', limited ->> 'message' using errcode = 'AB429';
    end if;
  end if;
  return new;
end;
$$;

create trigger sanket_reports_intake_guard
  before insert on public.sanket_reports
  for each row execute function public.sanket_reports_intake_guard();

-- Reporter contact details live in their own table.
create function public.sanket_report_contacts_intake_guard() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if pg_catalog.length(new.reporter_name) > 120 or pg_catalog.length(new.reporter_phone) > 32 then
    raise exception 'Reporter details are too long (name 120, phone 32 characters at most)' using errcode = '22001';
  end if;
  return new;
end;
$$;

create trigger sanket_report_contacts_intake_guard
  before insert on public.sanket_report_contacts
  for each row execute function public.sanket_report_contacts_intake_guard();

-- ---------------------------------------------------------------------------
-- 3. Report submission (same signature and contract, plus rate_limited)
-- ---------------------------------------------------------------------------

create or replace function public.ops_submit_report(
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
  limited jsonb;
  report_code text;
  anonymous boolean;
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
  anonymous := public.ops_actor_is_anonymous(actor);

  if p_simulation_run_id is null then
    -- A limit is temporary: answer without a receipt so the same request can be retried later.
    limited := public.ops_public_report_limit(actor);
    if limited is not null then
      return limited || pg_catalog.jsonb_build_object('replayed', false);
    end if;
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
        and (anonymous or not exists (select 1 from public.user_profiles where id = actor and display_name like '[STG]%')) then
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
        'dataset', public.ops_dataset_of(r.simulation_run_id, r.id, r.summary), 'createdAt', r.created_at,
        'identity', case when anonymous then 'unverified' else 'account' end)
      from public.sanket_reports r where r.id = report_code);
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'submit_report', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Responders: open incidents and atomic claims
-- ---------------------------------------------------------------------------

alter table public.ops_mutation_receipts drop constraint ops_mutation_receipts_operation_check;
alter table public.ops_mutation_receipts add constraint ops_mutation_receipts_operation_check
  check (operation in ('decide_action', 'dispatch', 'submit_report', 'field_update', 'claim_incident'));

-- The approved responder (role helper) currently holding this report, or any report
-- of the same NIRIKSHA incident. Staff who approved a dispatch are not responders.
create function public.ops_report_claimed_by(p_report_id text) returns uuid
language sql
stable
set search_path = pg_catalog, public, pg_temp
as $$
  select a.helper_id
  from public.sanket_report_assignments a
  join public.user_profiles p on p.id = a.helper_id and p.role = 'helper'
  where a.ended_at is null
    and (a.report_id = p_report_id or a.report_id in (
      select m2.report_id
      from public.niriksha_incident_reports m1
      join public.niriksha_incident_reports m2 on m2.incident_id = m1.incident_id and m2.ended_at is null
      where m1.report_id = p_report_id and m1.ended_at is null))
  order by a.assigned_at
  limit 1
$$;

-- Dispatched incidents that no responder holds yet, in a dataset mode. No reporter
-- contact details: those are visible only once a responder holds the incident.
create function public.companion_open_incidents(p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);

  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', r.id, 'assignedReportId', null,
      'incidentId', (select m.incident_id from public.niriksha_incident_reports m where m.report_id = r.id and m.ended_at is null),
      'summary', r.summary, 'urgency', r.urgency, 'category', r.category, 'status', r.status,
      'verification', r.verification_status, 'locality', r.locality, 'taluk', r.taluk, 'district', r.district,
      'latitude', r.latitude, 'longitude', r.longitude, 'peopleTrapped', r.people_trapped_count,
      'peopleAffected', r.people_affected_count, 'simulated', r.simulation_run_id is not null,
      'order', pg_catalog.jsonb_build_object(
        'id', o.id, 'status', o.status, 'priority', o.priority, 'missionBrief', o.mission_brief,
        'dispatchedAt', o.dispatched_at, 'updatedAt', o.updated_at),
      'unit', case when u.id is null then null else pg_catalog.jsonb_build_object(
        'id', u.id, 'name', u.name, 'agency', u.agency, 'status', u.status, 'personnel', u.personnel_count) end,
      'supplies', null,
      'field', public.ops_field_status_of(o.id))
      order by case o.priority when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, o.dispatched_at)
    from public.sena_dispatch_orders o
    join public.sanket_reports r on r.id = o.incident_id
    left join public.sena_response_units u on u.id = o.unit_id
    where o.status not in ('resolved', 'reassigned')
      and r.status not in ('resolved', 'closed')
      and public.ops_report_claimed_by(r.id) is null
      and public.ops_dataset_visible(p_dataset_mode, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary),
        r.simulation_run_id, null)
  ), '[]'::jsonb);
end;
$$;

-- Claims a dispatched incident for the calling responder. The dispatch order row is
-- locked, so of two simultaneous claims exactly one succeeds; the other is told who
-- was first. Idempotent through ops_mutation_receipts.
create function public.companion_claim_incident(
  p_idempotency_key text,
  p_report_id text,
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
  request jsonb := pg_catalog.jsonb_build_object('reportId', p_report_id, 'mode', p_dataset_mode);
  prior jsonb;
  result jsonb;
  report_row public.sanket_reports%rowtype;
  order_row public.sena_dispatch_orders%rowtype;
  order_id text;
  holder uuid;
  label text;
begin
  if actor is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_authenticated', 'message', 'Sign in to claim an incident.');
  end if;
  if not public.has_active_role('helper') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden',
      'message', 'Only approved, active responders can claim incidents.');
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  prior := public.ops_receipt_lookup(p_idempotency_key, actor, 'claim_incident', request);
  if prior is not null then
    return prior;
  end if;

  select * into report_row from public.sanket_reports where id = p_report_id;
  if not found or report_row.origin_kind <> 'user_submission' then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'incident_not_found', 'message', 'Incident not found.');
  elsif not public.ops_dataset_visible(p_dataset_mode,
      public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary), report_row.simulation_run_id, null) then
    result := pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch',
      'message', 'This incident belongs to a different dataset than this screen.');
  else
    order_id := public.ops_order_for_report(report_row.id);
    if order_id is not null then
      select * into order_row from public.sena_dispatch_orders where id = order_id for update;
    end if;
    if order_id is null or order_row.status in ('resolved', 'reassigned') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'no_active_dispatch',
        'message', 'This incident has no approved dispatch yet. It can be claimed once a dispatch is approved.');
    elsif report_row.status in ('resolved', 'closed') then
      result := pg_catalog.jsonb_build_object('ok', false, 'code', 'order_closed', 'message', 'This incident is already closed.');
    else
      holder := public.ops_report_claimed_by(order_row.incident_id);
      if holder = actor then
        result := pg_catalog.jsonb_build_object('ok', true, 'reportId', order_row.incident_id, 'orderId', order_row.id,
          'alreadyYours', true);
      elsif holder is not null then
        result := pg_catalog.jsonb_build_object('ok', false, 'code', 'already_claimed',
          'message', 'Another responder has already claimed this incident.',
          'details', pg_catalog.jsonb_build_object('claimedBy',
            (select coalesce(display_name, 'Responder') from public.user_profiles where id = holder)));
      else
        select coalesce(display_name, 'Responder') into label from public.user_profiles where id = actor;
        update public.sanket_report_assignments set ended_at = pg_catalog.now()
        where report_id = order_row.incident_id and ended_at is null;
        insert into public.sanket_report_assignments (report_id, helper_id, assigned_by, note, helper_name_snapshot)
        values (order_row.incident_id, actor, actor, 'Claimed from the ABHEDYA Companion', label);
        insert into public.audit_records (actor_id, action, entity_type, entity_id, changed_fields)
        values (actor, 'report_claimed', 'sanket_report', order_row.incident_id,
          pg_catalog.jsonb_build_object('helper_id', actor, 'order_id', order_row.id, 'via', 'companion'));
        result := pg_catalog.jsonb_build_object('ok', true, 'reportId', order_row.incident_id, 'orderId', order_row.id,
          'alreadyYours', false, 'claimedAt', pg_catalog.now());
      end if;
    end if;
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'claim_incident', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. field.reported
-- ---------------------------------------------------------------------------

create function public.agent_on_field_report() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.agent_emit_event('field.reported', 'incident', new.incident_id,
    pg_catalog.jsonb_build_object('reportId', new.incident_id, 'fieldReportId', new.id, 'orderId', new.order_id,
      'unitId', new.unit_id, 'status', new.status, 'note', new.note, 'rescuedCount', new.rescued_count,
      'blocked', new.status = 'blocked', 'actorLabel', new.actor_label,
      'simulated', new.simulation_run_id is not null),
    new.incident_id, new.simulation_run_id, 'field.reported:' || new.id);
  return null;
end;
$$;

create trigger agent_events_field_reports
  after insert on public.ops_field_reports
  for each row execute function public.agent_on_field_report();

insert into public.agent_routes (event_type, agent) values
  ('field.reported', 'TATPAR'),
  ('field.reported', 'RAKSHA');

-- ---------------------------------------------------------------------------
-- 6. Unverified identities for the Command Centre
-- ---------------------------------------------------------------------------

create function public.ops_unverified_report_ids() returns text[]
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.array_agg(r.id order by r.id)
    from public.sanket_reports r
    join auth.users u on u.id = r.owner_id and u.is_anonymous
    where r.simulation_run_id is null and r.status not in ('closed')
  ), '{}'::text[]);
end;
$$;

-- ---------------------------------------------------------------------------
-- Ownership and grants
-- ---------------------------------------------------------------------------

alter function public.ops_actor_is_anonymous(uuid) owner to postgres;
alter function public.guard_anonymous_privileges() owner to postgres;
alter function public.guard_anonymous_helper_request() owner to postgres;
alter function public.ops_public_report_limit(uuid) owner to postgres;
alter function public.sanket_reports_intake_guard() owner to postgres;
alter function public.sanket_report_contacts_intake_guard() owner to postgres;
alter function public.ops_report_claimed_by(text) owner to postgres;
alter function public.companion_open_incidents(text) owner to postgres;
alter function public.companion_claim_incident(text, text, text) owner to postgres;
alter function public.agent_on_field_report() owner to postgres;
alter function public.ops_unverified_report_ids() owner to postgres;

revoke all on function public.ops_actor_is_anonymous(uuid) from public, anon, authenticated;
revoke all on function public.guard_anonymous_privileges() from public, anon, authenticated;
revoke all on function public.guard_anonymous_helper_request() from public, anon, authenticated;
revoke all on function public.ops_public_report_limit(uuid) from public, anon, authenticated;
revoke all on function public.sanket_reports_intake_guard() from public, anon, authenticated;
revoke all on function public.sanket_report_contacts_intake_guard() from public, anon, authenticated;
revoke all on function public.ops_report_claimed_by(text) from public, anon, authenticated;
revoke all on function public.agent_on_field_report() from public, anon, authenticated;
revoke all on function public.companion_open_incidents(text) from public, anon;
revoke all on function public.companion_claim_incident(text, text, text) from public, anon;
revoke all on function public.ops_unverified_report_ids() from public, anon;
grant execute on function public.companion_open_incidents(text) to authenticated;
grant execute on function public.companion_claim_incident(text, text, text) to authenticated;
grant execute on function public.ops_unverified_report_ids() to authenticated;

commit;

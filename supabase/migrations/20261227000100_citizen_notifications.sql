-- In-app notifications for citizens.
--
-- Each notification is a fact the citizen is entitled to see about their own report,
-- recorded in the same transaction as the change that caused it:
--   report_received    the report was stored (status history: submitted)
--   under_review       the response team started reviewing it (status history: under_review)
--   team_assigned      a dispatch order was created for the report's incident
--   team_on_the_way    the order moved to en_route
--   responder_update   the team reached the location (on_scene), or reported being held up
--                      (blocked; the responder's note is never shown)
--   incident_resolved  the dispatch was resolved, or the report was resolved
--   report_closed      an administrator closed the report without sending a team
--   team_message       a SANDESH citizen update that a person approved (SANDESH remains the
--                      agent that composes messages; its human-approval rule is unchanged)
--
-- Isolation: one row per citizen and report. A citizen reads only rows addressed to their
-- own account (row security), and the text names only their own report, the incident and
-- the responding agency, never another citizen's report or contact details.
-- No row is written by a browser; only these triggers write, and only read_at can change,
-- through companion_mark_notifications_read for the citizen's own rows.
-- Simulated reports get no notifications. Nothing here sends email or SMS.
--
-- Forward-only. No existing record changes; notifications start with the next change.
begin;

create table public.citizen_notifications (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.user_profiles(id) on delete cascade,
  report_id text not null references public.sanket_reports(id) on delete cascade,
  incident_id text,
  kind text not null check (kind in ('report_received', 'under_review', 'team_assigned', 'team_on_the_way',
    'responder_update', 'incident_resolved', 'report_closed', 'team_message')),
  title text not null check (length(pg_catalog.btrim(title)) between 1 and 120),
  body text not null check (length(pg_catalog.btrim(body)) between 1 and 1000),
  source_key text not null,
  created_at timestamptz not null default pg_catalog.now(),
  read_at timestamptz,
  unique (user_id, source_key)
);
create index citizen_notifications_inbox on public.citizen_notifications (user_id, created_at desc);

alter table public.citizen_notifications enable row level security;
create policy citizen_notifications_own on public.citizen_notifications
  for select to authenticated using (user_id = auth.uid());
revoke all on public.citizen_notifications from public, anon, authenticated;
grant select on public.citizen_notifications to authenticated;

-- Only read_at may ever change.
create function public.citizen_notifications_guard() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Notifications are kept' using errcode = '42501';
  end if;
  if (new.id, new.user_id, new.report_id, new.incident_id, new.kind, new.title, new.body, new.source_key, new.created_at)
     is distinct from (old.id, old.user_id, old.report_id, old.incident_id, old.kind, old.title, old.body, old.source_key, old.created_at)
     or (old.read_at is not null and new.read_at is distinct from old.read_at) then
    raise exception 'Only an unread notification can be marked read' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger citizen_notifications_guard before update or delete on public.citizen_notifications
  for each row execute function public.citizen_notifications_guard();

-- Records one notification for the owner of a report (live and staging-test citizen
-- reports; never simulated ones). A repeated source key for the same citizen is ignored.
create function public.citizen_notify(
  p_report_id text, p_kind text, p_title text, p_body text, p_source_key text
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
begin
  select * into report_row from public.sanket_reports where id = p_report_id;
  if report_row.id is null or report_row.owner_id is null or report_row.simulation_run_id is not null
     or report_row.origin_kind <> 'user_submission' then
    return;
  end if;
  insert into public.citizen_notifications (user_id, report_id, incident_id, kind, title, body, source_key)
  values (report_row.owner_id, report_row.id, public.niriksha_active_incident_of(report_row.id), p_kind,
    p_title, p_body, p_source_key)
  on conflict (user_id, source_key) do nothing;
end;
$$;

-- The reports a dispatch speaks for: every active, non-disputed report of the order's
-- incident (the same rule SANDESH uses), or the order's own report.
create function public.citizen_order_recipients(p_report_id text) returns setof text
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select distinct coalesce(m2.report_id, p_report_id)
  from (select p_report_id as report_id) base
  left join public.niriksha_incident_reports m on m.report_id = base.report_id and m.ended_at is null
  left join public.niriksha_incident_reports m2 on m2.incident_id = m.incident_id and m2.ended_at is null
  left join public.sanket_reports r2 on r2.id = m2.report_id
  where m2.report_id is null or r2.verification_status <> 'disputed'
$$;

-- Status history: received, under review, resolved, closed without a team.
create function public.citizen_notify_from_status() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.to_status = 'submitted' and new.from_status is null then
    perform public.citizen_notify(new.report_id, 'report_received', 'Report received',
      'Your report ' || new.report_id || ' was received. The response team will review it.', 'received:' || new.report_id);
  elsif new.to_status = 'under_review' then
    perform public.citizen_notify(new.report_id, 'under_review', 'Report under review',
      'The response team is reviewing your report ' || new.report_id || '.', 'under_review:' || new.report_id);
  elsif new.to_status = 'resolved' then
    perform public.citizen_notify(new.report_id, 'incident_resolved', 'Response completed',
      'The response for your report ' || new.report_id || ' has been completed. If you still need help, send a new report or call 112.',
      'resolved:' || new.report_id);
  elsif new.to_status = 'closed' and coalesce(new.note, '') like 'Closed without a dispatch:%' then
    -- The dismissal note is written for the reporter (category only, never the internal reason).
    perform public.citizen_notify(new.report_id, 'report_closed', 'Report closed',
      'Your report ' || new.report_id || ' was closed without sending a team. ' || new.note
        || ' If you still need help, send a new report or call 112.',
      'closed:' || new.report_id);
  end if;
  return null;
end;
$$;
create trigger citizen_notifications_from_status after insert on public.sanket_report_status_history
  for each row execute function public.citizen_notify_from_status();

-- Dispatch orders: team assigned, on the way, on scene, resolved.
create function public.citizen_notify_from_order() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  agency text;
  recipient text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return null;
  end if;
  select coalesce(u.agency, 'A response team') into agency from public.sena_response_units u where u.id = new.unit_id;
  agency := coalesce(agency, 'A response team');
  for recipient in select public.citizen_order_recipients(new.incident_id) loop
    if tg_op = 'INSERT' and new.status in ('pending_dispatch', 'dispatched') then
      perform public.citizen_notify(recipient, 'team_assigned', 'Rescue team assigned',
        agency || ' has been assigned to the emergency in your report ' || recipient || '.', 'assigned:' || new.id);
    elsif new.status = 'en_route' then
      perform public.citizen_notify(recipient, 'team_on_the_way', 'Team on the way',
        'The team (' || agency || ') is on the way to the location in your report ' || recipient || '.', 'en_route:' || new.id);
    elsif new.status in ('on_scene', 'operation_underway') then
      perform public.citizen_notify(recipient, 'responder_update', 'Team has arrived',
        'The team (' || agency || ') has reached the location in your report ' || recipient || '.', 'on_scene:' || new.id);
    elsif new.status = 'resolved' then
      perform public.citizen_notify(recipient, 'incident_resolved', 'Response completed',
        'The response for your report ' || recipient || ' has been completed. If you still need help, send a new report or call 112.',
        'resolved:' || recipient);
    end if;
  end loop;
  return null;
end;
$$;
create trigger citizen_notifications_from_order after insert or update of status on public.sena_dispatch_orders
  for each row execute function public.citizen_notify_from_order();

-- Field reports: a held-up team (the responder's note is not shown to citizens).
create function public.citizen_notify_from_field() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  recipient text;
begin
  if new.status = 'blocked' and new.simulation_run_id is null then
    for recipient in select public.citizen_order_recipients(new.incident_id) loop
      perform public.citizen_notify(recipient, 'responder_update', 'Team delayed',
        'The team on the way to the location in your report ' || recipient || ' is held up and is finding another route.',
        'blocked:' || new.order_id);
    end loop;
  end if;
  return null;
end;
$$;
create trigger citizen_notifications_from_field after insert on public.ops_field_reports
  for each row execute function public.citizen_notify_from_field();

-- Approved SANDESH citizen updates.
create function public.citizen_notify_from_message() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.audience = 'citizen' and new.report_id is not null and new.simulation_run_id is null then
    perform public.citizen_notify(new.report_id, 'team_message', 'Message from the response team', new.body,
      'message:' || new.id::text);
  end if;
  return null;
end;
$$;
create trigger citizen_notifications_from_message after insert on public.sandesh_messages
  for each row execute function public.citizen_notify_from_message();

-- The citizen's own notifications (newest first) and unread count.
create function public.companion_my_notifications(p_limit integer default 50)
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
  return pg_catalog.jsonb_build_object(
    'unread', (select count(*) from public.citizen_notifications where user_id = auth.uid() and read_at is null),
    'items', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', n.id, 'kind', n.kind, 'title', n.title, 'body', n.body, 'reportId', n.report_id,
        'incidentId', n.incident_id, 'createdAt', n.created_at, 'readAt', n.read_at) order by n.created_at desc, n.id desc)
      from (select * from public.citizen_notifications where user_id = auth.uid()
            order by created_at desc, id desc limit greatest(1, least(coalesce(p_limit, 50), 200))) n), '[]'::jsonb));
end;
$$;

-- Marks the citizen's own notifications read (all unread ones when p_ids is null).
create function public.companion_mark_notifications_read(p_ids bigint[] default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  changed integer;
begin
  if auth.uid() is null or not public.has_active_role('victim') then
    raise exception 'An active citizen account is required' using errcode = '42501';
  end if;
  update public.citizen_notifications
  set read_at = pg_catalog.now()
  where user_id = auth.uid() and read_at is null and (p_ids is null or id = any(p_ids));
  get diagnostics changed = row_count;
  return pg_catalog.jsonb_build_object('ok', true, 'marked', changed);
end;
$$;

alter table public.citizen_notifications owner to postgres;
alter function public.citizen_notifications_guard() owner to postgres;
alter function public.citizen_notify(text, text, text, text, text) owner to postgres;
alter function public.citizen_order_recipients(text) owner to postgres;
alter function public.citizen_notify_from_status() owner to postgres;
alter function public.citizen_notify_from_order() owner to postgres;
alter function public.citizen_notify_from_field() owner to postgres;
alter function public.citizen_notify_from_message() owner to postgres;
alter function public.companion_my_notifications(integer) owner to postgres;
alter function public.companion_mark_notifications_read(bigint[]) owner to postgres;

revoke all on function public.citizen_notifications_guard() from public, anon, authenticated;
revoke all on function public.citizen_notify(text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.citizen_order_recipients(text) from public, anon, authenticated;
revoke all on function public.citizen_notify_from_status() from public, anon, authenticated;
revoke all on function public.citizen_notify_from_order() from public, anon, authenticated;
revoke all on function public.citizen_notify_from_field() from public, anon, authenticated;
revoke all on function public.citizen_notify_from_message() from public, anon, authenticated;
revoke all on function public.companion_my_notifications(integer) from public, anon;
revoke all on function public.companion_mark_notifications_read(bigint[]) from public, anon;
grant execute on function public.companion_my_notifications(integer) to authenticated;
grant execute on function public.companion_mark_notifications_read(bigint[]) to authenticated;

commit;

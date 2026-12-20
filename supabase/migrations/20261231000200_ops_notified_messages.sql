-- Which SANDESH citizen messages reached a citizen's in-app inbox, for staff screens.
-- Staff cannot read citizen_notifications (each citizen reads only their own), so this returns
-- only message ids and whether the citizen has read them: no notification text, no citizen.
-- Messages recorded before in-app notifications existed, simulated ones, and reports without an
-- account never appear here, and the screens say so instead of claiming delivery.
--
-- Read-only. Forward-only. No record changes.
begin;

create function public.ops_notified_messages() returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'messageId', substr(n.source_key, 9), 'shownAt', n.created_at, 'read', n.read_at is not null))
    from public.citizen_notifications n
    where n.kind = 'team_message' and n.source_key like 'message:%'
  ), '[]'::jsonb);
end;
$$;

alter function public.ops_notified_messages() owner to postgres;
revoke all on function public.ops_notified_messages() from public, anon;
grant execute on function public.ops_notified_messages() to authenticated;

commit;

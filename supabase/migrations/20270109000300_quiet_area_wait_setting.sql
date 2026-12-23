-- How long an area must be silent before NIRIKSHA flags it, as an audited administrator setting.
--
-- 20270109000200 reads the wait from the niriksha.flag_quiet_area policy guard quiet_minutes
-- (60 by default), but no function could change a guard, so a change would have needed a direct
-- table edit outside the audit trail. set_quiet_area_wait changes only that one value, only for an
-- active administrator, only between 5 and 240 minutes, with a reason, and records the old and new
-- values in audit_records. Nothing else about the policy (its mode, approvals) changes.
--
-- Forward-only. One function; no table, policy or row changes.
begin;

create function public.set_quiet_area_wait(p_minutes integer, p_reason text) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  previous jsonb;
begin
  if auth.uid() is null or not public.has_active_role('admin') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Admin access is required.');
  end if;
  if p_minutes is null or p_minutes not between 5 and 240 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'The wait must be between 5 and 240 minutes.');
  end if;
  if length(pg_catalog.btrim(coalesce(p_reason, ''))) < 5 then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_input', 'message', 'Give a reason (at least 5 characters).');
  end if;
  select guards into previous from public.execution_policies where action_type = 'niriksha.flag_quiet_area' for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'policy_not_found');
  end if;
  update public.execution_policies
  set guards = pg_catalog.jsonb_set(coalesce(guards, '{}'::jsonb), '{quiet_minutes}', pg_catalog.to_jsonb(p_minutes)),
      updated_by = auth.uid(), updated_at = pg_catalog.now()
  where action_type = 'niriksha.flag_quiet_area';
  insert into public.audit_records (actor_id, actor_kind, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'quiet_area_wait_changed', 'execution_policy', 'niriksha.flag_quiet_area',
    pg_catalog.jsonb_build_object('from', previous -> 'quiet_minutes', 'to', p_minutes, 'reason', pg_catalog.btrim(p_reason)));
  return pg_catalog.jsonb_build_object('ok', true, 'quietMinutes', p_minutes, 'previous', previous -> 'quiet_minutes');
end;
$$;

alter function public.set_quiet_area_wait(integer, text) owner to postgres;
revoke all on function public.set_quiet_area_wait(integer, text) from public, anon;
grant execute on function public.set_quiet_area_wait(integer, text) to authenticated;

commit;

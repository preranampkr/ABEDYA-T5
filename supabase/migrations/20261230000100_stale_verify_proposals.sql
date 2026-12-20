-- A TATPAR "verify this report" proposal is moot once the report is verified (usually by a
-- person reviewing it directly). It is cancelled then, with the reason and an audit record,
-- so no pointless decision is left waiting in the Command Centre.
--
-- Forward-only. Existing waiting proposals are left as they are.
begin;

create function public.agent_cancel_moot_verifications() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  cancelled record;
begin
  if new.verification_status = 'verified' and old.verification_status is distinct from 'verified' then
    for cancelled in
      update public.agent_actions
      set status = 'cancelled', decided_by = new.verified_by, decided_at = pg_catalog.now(),
          decision_reason = 'Report ' || new.id || ' was already verified; this proposal is no longer needed.',
          updated_at = pg_catalog.now()
      where action_type = 'tatpar.verify_incident' and target_id = new.id and status in ('awaiting_approval', 'escalated')
      returning id
    loop
      insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
      values (new.verified_by, 'system', 'Orchestrator', 'agent_action_cancelled', 'agent_action', cancelled.id::text,
        pg_catalog.jsonb_build_object('reason', 'report already verified', 'report_id', new.id));
    end loop;
  end if;
  return null;
end;
$$;

create trigger agent_cancel_moot_verifications after update of verification_status on public.sanket_reports
  for each row execute function public.agent_cancel_moot_verifications();

alter function public.agent_cancel_moot_verifications() owner to postgres;
revoke all on function public.agent_cancel_moot_verifications() from public, anon, authenticated;

commit;

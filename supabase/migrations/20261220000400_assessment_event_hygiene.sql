begin;

-- ============================================================================
-- Phase 1: stop re-assessments from flooding the agent queue.
--
-- 1. incident.assessed is emitted on the first assessment of a report and
--    afterwards only when the priority, score or confidence actually change.
--    Re-assessing an unchanged report still refreshes assessed_at and factors
--    but no longer creates events or tasks.
-- 2. agent_tasks gains a terminal 'superseded' status, for tasks that must
--    never run (for example those created by the old page-load re-assessment).
--    Superseding never deletes tasks or events, and is audited.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Emit incident.assessed only on a material change
-- ----------------------------------------------------------------------------
create or replace function public.agent_on_medha_analysis() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  sim uuid;
begin
  if tg_op = 'UPDATE'
     and new.suggested_priority is not distinct from old.suggested_priority
     and new.score is not distinct from old.score
     and new.confidence is not distinct from old.confidence then
    return null;
  end if;
  select simulation_run_id into sim from public.sanket_reports where id = new.report_id;
  perform public.agent_emit_event('incident.assessed', 'incident', new.report_id,
    pg_catalog.jsonb_build_object('reportId', new.report_id, 'priority', new.suggested_priority,
      'score', new.score, 'confidence', new.confidence, 'algorithmVersion', new.algorithm_version),
    new.report_id, sim, 'incident.assessed:' || new.report_id || ':' || new.assessed_at::text);
  return null;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Terminal 'superseded' task status
-- ----------------------------------------------------------------------------
alter table public.agent_tasks
  add column superseded_at timestamptz,
  add column superseded_reason text;

alter table public.agent_tasks drop constraint agent_tasks_status_check;
alter table public.agent_tasks add constraint agent_tasks_status_check
  check (status in ('pending', 'running', 'succeeded', 'dead', 'superseded'));
alter table public.agent_tasks add constraint agent_tasks_superseded_consistency check (
  (status = 'superseded' and superseded_at is not null and length(pg_catalog.btrim(superseded_reason)) >= 10)
  or (status <> 'superseded' and superseded_at is null and superseded_reason is null)
);

-- Defence in depth: whatever function or role touches a superseded task, it
-- stays exactly as it is. Claiming, completing, failing, lease recovery and
-- worker takeover all go through UPDATE, so none can revive it.
create function public.agent_tasks_superseded_is_terminal() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.status = 'superseded' then
    raise exception 'Agent task % is superseded and can never change again', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger agent_tasks_superseded_terminal
  before update on public.agent_tasks
  for each row execute function public.agent_tasks_superseded_is_terminal();

-- Supersedes exactly the listed pending tasks, or nothing. The caller states
-- how many tasks it expects; any missing, duplicate or non-pending id aborts
-- the whole call, so a wrong list can never retire a broader set of tasks.
create function public.agent_supersede_tasks(p_task_ids bigint[], p_expected_count integer, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  requested integer := coalesce(pg_catalog.cardinality(p_task_ids), 0);
  distinct_ids integer;
  locked_pending integer;
  reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  now_at timestamptz := pg_catalog.now();
begin
  if requested = 0 or requested > 1000 or requested <> p_expected_count then
    raise exception 'Expected % task ids, received %', p_expected_count, requested;
  end if;
  select count(distinct id) into distinct_ids from pg_catalog.unnest(p_task_ids) as ids(id);
  if distinct_ids <> requested then
    raise exception 'Task id list contains duplicates';
  end if;
  if length(reason) < 10 or length(reason) > 500 then
    raise exception 'A reason of 10 to 500 characters is required';
  end if;

  -- Lock first, then verify every listed task is still pending.
  perform 1 from public.agent_tasks where id = any(p_task_ids) order by id for update;
  select count(*) into locked_pending from public.agent_tasks where id = any(p_task_ids) and status = 'pending';
  if locked_pending <> requested then
    raise exception 'Only % of % listed tasks exist and are pending; nothing was changed', locked_pending, requested;
  end if;

  update public.agent_tasks
  set status = 'superseded', superseded_at = now_at, superseded_reason = reason,
      lease_owner = null, lease_expires_at = null, updated_at = now_at
  where id = any(p_task_ids);

  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (null, 'system', 'Agent task recovery', 'agent_tasks_superseded', 'agent_task_batch',
    (select min(id)::text || '..' || max(id)::text from pg_catalog.unnest(p_task_ids) as ids(id)),
    pg_catalog.jsonb_build_object('count', requested, 'reason', reason,
      'task_ids', pg_catalog.to_jsonb(p_task_ids)));
  return pg_catalog.jsonb_build_object('ok', true, 'superseded', requested, 'at', now_at);
end;
$$;

alter function public.agent_tasks_superseded_is_terminal() owner to postgres;
revoke all on function public.agent_tasks_superseded_is_terminal() from public, anon, authenticated, service_role;
alter function public.agent_supersede_tasks(bigint[], integer, text) owner to postgres;
revoke all on function public.agent_supersede_tasks(bigint[], integer, text) from public, anon, authenticated;
grant execute on function public.agent_supersede_tasks(bigint[], integer, text) to service_role;

commit;

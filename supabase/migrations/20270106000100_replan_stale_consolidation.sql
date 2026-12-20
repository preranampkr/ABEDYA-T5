-- Re-plan a report whose approved grouping went stale.
--
-- Why: NIRIKSHA proposes how to group a report; under the supervised cap a person approves it.
-- If another report arrives in between, the approval's re-check correctly refuses the stale plan
-- (stale_consolidation), but nothing re-planned it, so the report was left with no incident and no
-- new proposal (seen on staging, SNK-0059 on 2026-12-20). The worker path already retries; this
-- adds the same re-plan to the human approval path. Only ops_decide_action changes (verbatim copy
-- of 20261222000100 plus one branch); no existing row is touched.

create or replace function public.ops_decide_action(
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

  -- An approved grouping that no longer matches the picture (another report arrived meanwhile) is
  -- refused by its re-check. NIRIKSHA then re-plans the report with the current picture, so it is
  -- never left without an incident or a proposal. The event goes to NIRIKSHA only, once per action.
  if p_decision = 'approve' and action_row.action_type = 'niriksha.consolidate_report'
     and (select status from public.agent_actions where id = p_action_id) = 'failed'
     and result -> 'result' ->> 'code' = 'stale_consolidation' then
    perform public.agent_emit_event('incident.reported', 'incident', action_row.target_id,
      pg_catalog.jsonb_build_object('reportId', action_row.target_id, 'replanAfter', p_action_id, 'reason', 'stale_consolidation',
        'simulated', action_row.simulation_run_id is not null),
      action_row.target_id, action_row.simulation_run_id, 'incident.reported:replan:' || p_action_id);
    result := result || pg_catalog.jsonb_build_object('replanned', true,
      'message', 'The picture changed since this was proposed, so it was not applied. NIRIKSHA is re-checking the report.');
  end if;

  insert into public.ops_mutation_receipts (idempotency_key, actor_id, operation, request, response)
  values (p_idempotency_key, actor, 'decide_action', request, result);
  return result || pg_catalog.jsonb_build_object('replayed', false,
    'requestHash', left(public.ops_request_hash(request), 12));
end;
$$;

revoke all on function public.ops_decide_action(text, uuid, text, text, text, jsonb) from public, anon;
grant execute on function public.ops_decide_action(text, uuid, text, text, text, jsonb) to authenticated;

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import { seedBrahmavarFlood } from '../../worker/scenarios.ts'
import {
  authenticateRequest,
  getQueryUrl,
  methodNotAllowed,
  readJsonBody,
  sendJson,
  type ActiveUserRole,
  type AuthenticatedContext,
} from '../_lib/server.ts'
import { markReplay, readIdempotencyKey } from '../_lib/idempotency.ts'

type Authenticator = (
  req: IncomingMessage,
  res: ServerResponse,
  allowedRoles?: ActiveUserRole[],
) => Promise<AuthenticatedContext | null>

interface RpcOutcome {
  ok?: boolean
  code?: string
  message?: string
  [key: string]: unknown
}

const STATUS_BY_CODE: Record<string, number> = {
  forbidden: 403,
  not_authenticated: 401,
  invalid_input: 400,
  action_not_found: 404,
  agent_not_found: 404,
  policy_not_found: 404,
  action_not_pending: 409,
  idempotency_key_reused: 409,
  dataset_mismatch: 409,
  idempotency_key_required: 400,
  invalid_idempotency_key: 400,
}

async function callRpc(db: SupabaseClient, fn: string, args: Record<string, unknown>, res: ServerResponse) {
  const { data, error } = await db.rpc(fn, args)
  if (error) {
    sendJson(res, 500, { error: 'The request could not be completed.', code: error.code })
    return
  }
  const outcome = (data ?? {}) as RpcOutcome
  if (outcome.ok === false) {
    if (typeof outcome.replayed === 'boolean') markReplay(res, outcome.replayed)
    sendJson(res, STATUS_BY_CODE[outcome.code ?? ''] ?? 422, {
      error: outcome.message ?? outcome.code, code: outcome.code,
      ...(typeof outcome.replayed === 'boolean' ? { replayed: outcome.replayed } : {}),
    })
    return
  }
  if (typeof outcome.replayed === 'boolean') markReplay(res, outcome.replayed, outcome.requestHash)
  sendJson(res, 200, outcome)
}

/** Everything is read through the user's own client, so RLS decides what they can see. */
async function handleGet(ctx: AuthenticatedContext, req: IncomingMessage, res: ServerResponse) {
  const limit = Math.min(100, Math.max(10, Number(getQueryUrl(req).searchParams.get('limit')) || 100))
  const [agents, policies, controls, actions, events, messages, tasks] = await Promise.all([
    ctx.db.from('agent_registry').select('*').order('agent'),
    ctx.db.from('execution_policies').select('*').order('action_type'),
    ctx.db.from('autonomy_controls').select('global_mode_cap, reason, set_at').maybeSingle(),
    ctx.db.from('agent_actions')
      .select('id, agent, action_type, target_id, args, rationale, simulated, simulation_run_id, correlation_id, resolved_mode, mode_inputs, guard_results, status, result, error, executed_by_kind, decided_at, decision_reason, created_at')
      .order('created_at', { ascending: false }).limit(limit),
    ctx.db.from('agent_events')
      .select('id, event_type, aggregate_id, correlation_id, causation_action_id, simulation_run_id, created_at')
      .order('id', { ascending: false }).limit(limit),
    ctx.db.from('sandesh_messages')
      .select('id, audience, report_id, district, body, composed_by, simulation_run_id, published_at')
      .order('published_at', { ascending: false }).limit(20),
    ctx.db.from('agent_tasks').select('agent, status').in('status', ['pending', 'running', 'dead']),
  ])
  const failed = [agents, policies, controls, actions, events, messages, tasks].find((r) => r.error)
  if (failed?.error) {
    sendJson(res, 500, { error: 'Agent state could not be loaded.', code: failed.error.code })
    return
  }
  const queue: Record<string, { pending: number; running: number; dead: number }> = {}
  for (const row of (tasks.data ?? []) as Array<{ agent: string; status: 'pending' | 'running' | 'dead' }>) {
    queue[row.agent] ??= { pending: 0, running: 0, dead: 0 }
    queue[row.agent][row.status]++
  }
  sendJson(res, 200, {
    agents: agents.data,
    policies: policies.data,
    controls: controls.data,
    actions: actions.data,
    events: events.data,
    messages: messages.data,
    queue,
    viewerRole: ctx.role,
  })
}

async function handlePost(ctx: AuthenticatedContext, req: IncomingMessage, res: ServerResponse) {
  let body: Record<string, unknown>
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body.', code: 'invalid_input' })
    return
  }
  const reason = typeof body.reason === 'string' ? body.reason : ''

  switch (body.operation) {
    case 'decide': {
      // An Idempotency-Key is required: a retry with the same key and payload returns the
      // first response; the same key with a different payload is refused (409). The dataset
      // mode stops a live screen acting on test or replay data.
      const key = readIdempotencyKey(req, body)
      if (!key.ok) {
        sendJson(res, 400, { error: key.message, code: key.code })
        return
      }
      return callRpc(ctx.db, 'ops_decide_action', {
        p_idempotency_key: key.key,
        p_action_id: body.actionId,
        p_decision: body.decision,
        p_reason: reason,
        p_dataset_mode: typeof body.datasetMode === 'string' ? body.datasetMode : 'live_demo',
        p_args_patch: body.argsPatch && typeof body.argsPatch === 'object' ? body.argsPatch : null,
      }, res)
    }
    case 'cancel':
      return callRpc(ctx.db, 'cancel_agent_action', { p_action_id: body.actionId, p_reason: reason }, res)
    case 'set_cap':
      return callRpc(ctx.db, 'set_autonomy_cap', { p_mode: body.mode, p_reason: reason }, res)
    case 'set_agent_enabled':
      return callRpc(ctx.db, 'set_agent_enabled', { p_agent: body.agent, p_enabled: body.enabled, p_reason: reason }, res)
    case 'set_policy':
      return callRpc(ctx.db, 'set_execution_policy', {
        p_action_type: body.actionType,
        p_mode_real: body.modeReal,
        p_mode_simulated: body.modeSimulated,
        p_reason: reason,
      }, res)
    case 'simulate': {
      // Seeds simulated records only; the service-role functions refuse to touch real ones.
      if (ctx.role !== 'admin') {
        sendJson(res, 403, { error: 'Only administrators can start a simulation.', code: 'forbidden' })
        return
      }
      try {
        const scenario = await seedBrahmavarFlood(
          {
            async rpc<T>(name: string, args: Record<string, unknown>) {
              const { data, error } = await ctx.adminDb.rpc(name, args)
              if (error) throw new Error(`${name}: ${error.message}`)
              return data as T
            },
          },
          ctx.userId,
        )
        sendJson(res, 200, { ok: true, simulated: true, ...scenario })
      } catch {
        sendJson(res, 500, { error: 'The simulation could not be started.', code: 'simulation_failed' })
      }
      return
    }
    case 'whatif_start':
    case 'whatif_end': {
      // What-if runs copy the live picture into a simulation run; administrators only. The
      // database functions check the role again and refuse anything that is not live or not a
      // what-if run. Agents react only when the worker runs.
      if (ctx.role !== 'admin') {
        sendJson(res, 403, { error: 'Only administrators can start or end a what-if run.', code: 'forbidden' })
        return
      }
      const { data, error } = body.operation === 'whatif_start'
        ? await ctx.adminDb.rpc('sim_whatif_start', {
          p_kind: body.kind, p_started_by: ctx.userId,
          p_params: body.params && typeof body.params === 'object' ? body.params : {},
        })
        : await ctx.adminDb.rpc('sim_whatif_end', { p_run_id: body.runId, p_ended_by: ctx.userId })
      if (error) {
        const known = error.code === '22023' || error.code === 'AB410' || error.code === '42501'
        sendJson(res, known ? (error.code === '42501' ? 403 : 409) : 500,
          { error: known ? error.message : 'The what-if run could not be changed.', code: known ? 'whatif_refused' : 'whatif_failed' })
        return
      }
      sendJson(res, 200, { ...(data as Record<string, unknown>), simulated: true })
      return
    }
    default:
      sendJson(res, 400, { error: 'Unknown operation.', code: 'invalid_input' })
  }
}

export function createAgentsHandler(authenticate: Authenticator = authenticateRequest) {
  return async function handler(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      methodNotAllowed(res, ['GET', 'POST'])
      return
    }
    const ctx = await authenticate(req, res, ['helper', 'admin'])
    if (!ctx) return
    if (req.method === 'GET') return handleGet(ctx, req, res)
    return handlePost(ctx, req, res)
  }
}

export default createAgentsHandler()

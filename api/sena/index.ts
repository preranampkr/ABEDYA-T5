import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  authenticateRequest,
  methodNotAllowed,
  readJsonBody,
  sendJson,
  type ActiveUserRole,
  type AuthenticatedContext,
} from '../_lib/server.ts'
import { markReplay, readIdempotencyKey } from '../_lib/idempotency.ts'

interface DbUnitRow {
  id: string
  name: string
  agency: string
  call_sign: string
  leader: string
  phone: string
  personnel_count: number
  status: 'available' | 'deployed' | 'rest'
  capabilities: string[]
  base_location: Record<string, unknown>
  current_location: Record<string, unknown>
  assigned_incident_id: string | null
}

interface DbDispatchRow {
  id: string
  incident_id: string
  unit_id: string
  unit_name: string
  status: string
  priority: string
  mission_brief: string
  dispatched_at: string
  updated_at: string
  assigned_by: string
  field_logs: Array<{ id: string; at: string; by: string; text: string; stage?: string }>
  outcome: {
    rescuedCount?: number
    assistedCount?: number
    notes?: string
    completedAt?: string
  } | null
  released_at?: string | null
  superseded_by?: string | null
  reassignment_reason?: string | null
}

interface SupabaseErrorLike {
  message: string
  code?: string
  details?: string | null
  hint?: string | null
}

interface DispatchRpcResult {
  ok: boolean
  code?: string
  message?: string
  details?: Record<string, unknown>
  order?: DbDispatchRow
  previousOrder?: DbDispatchRow
  incidentStatus?: string
  replayed?: boolean
  requestHash?: string
  entry?: Record<string, unknown>
}

export interface SenaWarning {
  code: string
  step: string
  message: string
}

type SenaAuthenticator = (
  req: IncomingMessage,
  res: ServerResponse,
  allowedRoles?: ActiveUserRole[],
) => Promise<AuthenticatedContext | null>

/** Stage values an operator may set through PATCH. 'reassigned' is set only by sena_reassign_unit. */
const OPERATOR_STAGES = new Set([
  'pending_dispatch',
  'dispatched',
  'en_route',
  'on_scene',
  'operation_underway',
  'resolved',
])

/** HTTP status for each structured error code returned by the dispatch RPCs. */
export const DISPATCH_ERROR_STATUS: Record<string, number> = {
  not_authenticated: 401,
  forbidden: 403,
  invalid_input: 400,
  approval_required: 400,
  incident_not_found: 404,
  unit_not_found: 404,
  incident_not_eligible: 409,
  incident_already_dispatched: 409,
  unit_unavailable: 409,
  no_active_dispatch: 409,
  stale_order: 409,
  order_closed: 409,
  idempotency_key_reused: 409,
  dataset_mismatch: 409,
  idempotency_key_required: 400,
  invalid_idempotency_key: 400,
}

class SenaRequestError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly details?: unknown
  /** Set when an idempotent request replayed a stored refusal. */
  replayed?: boolean

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

function mapUnit(row: DbUnitRow) {
  return {
    id: row.id,
    name: row.name,
    agency: row.agency,
    callSign: row.call_sign,
    leader: row.leader,
    phone: row.phone,
    personnelCount: row.personnel_count,
    status: row.status,
    capabilities: row.capabilities ?? [],
    baseLocation: row.base_location,
    currentLocation: row.current_location,
    assignedIncidentId: row.assigned_incident_id,
  }
}

function mapDispatch(row: DbDispatchRow) {
  return {
    id: row.id,
    incidentId: row.incident_id,
    unitId: row.unit_id,
    unitName: row.unit_name,
    status: row.status,
    priority: row.priority,
    missionBrief: row.mission_brief,
    dispatchedAt: row.dispatched_at,
    updatedAt: row.updated_at,
    assignedBy: row.assigned_by,
    fieldLogs: Array.isArray(row.field_logs) ? row.field_logs : [],
    outcome: row.outcome ?? null,
    releasedAt: row.released_at ?? null,
    supersededBy: row.superseded_by ?? null,
    reassignmentReason: row.reassignment_reason ?? null,
  }
}

/** Converts a Supabase/PostgREST error into a request error instead of dropping it. */
function databaseError(step: string, error: SupabaseErrorLike): SenaRequestError {
  if (error.code === 'PGRST202' || error.code === '42883') {
    return new SenaRequestError(
      503,
      'migration_required',
      `SENA database function for "${step}" is unavailable. Apply migration 20261218000100_sena_dispatch_integrity.sql.`,
    )
  }
  if (error.code === '42501') {
    return new SenaRequestError(403, 'forbidden', `Permission denied during ${step}.`)
  }
  // A unit from another dataset (live, staging test or simulation run): refused by the
  // sena_dispatch_orders_scope_guard trigger, whatever path created the order.
  if (error.code === 'AB409') {
    return new SenaRequestError(409, 'dataset_mismatch', error.message)
  }
  return new SenaRequestError(500, 'database_error', `SENA ${step} failed: ${error.message}`, {
    dbCode: error.code ?? null,
  })
}

async function callDispatchRpc(
  auth: AuthenticatedContext,
  fn:
    | 'sena_commit_assignment'
    | 'ops_dispatch'
    | 'sena_reassign_unit'
    | 'sena_resolve_dispatch'
    | 'sena_update_dispatch_stage'
    | 'sena_append_field_log'
    | 'ops_cancel_dispatch',
  args: Record<string, unknown>,
): Promise<DispatchRpcResult> {
  const { data, error } = await auth.db.rpc(fn, args)
  if (error) throw databaseError(fn, error as SupabaseErrorLike)

  const result = data as DispatchRpcResult | null
  if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
    throw new SenaRequestError(502, 'invalid_database_response', `${fn} returned an unexpected response.`)
  }
  if (!result.ok) {
    const code = result.code ?? 'dispatch_failed'
    const refusal = new SenaRequestError(
      DISPATCH_ERROR_STATUS[code] ?? 400,
      code,
      result.message ?? 'Dispatch request was rejected.',
      result.details,
    )
    if (typeof result.replayed === 'boolean') refusal.replayed = result.replayed
    throw refusal
  }
  return result
}

function requiredString(body: Record<string, unknown>, key: string): string {
  return typeof body[key] === 'string' ? (body[key] as string).trim() : ''
}

async function handleGet(auth: AuthenticatedContext, res: ServerResponse) {
  const [unitsResult, dispatchesResult] = await Promise.all([
    auth.db.from('sena_response_units').select('*').order('id', { ascending: true }),
    auth.db.from('sena_dispatch_orders').select('*').order('dispatched_at', { ascending: false }),
  ])
  if (unitsResult.error) throw databaseError('unit listing', unitsResult.error as SupabaseErrorLike)
  if (dispatchesResult.error) throw databaseError('dispatch listing', dispatchesResult.error as SupabaseErrorLike)

  const rows = dispatchesResult.data as DbDispatchRow[]
  sendJson(res, 200, {
    units: (unitsResult.data as DbUnitRow[]).map(mapUnit),
    // Newest first; superseded orders are returned separately as history.
    dispatches: rows.filter((row) => row.status !== 'reassigned').map(mapDispatch),
    reassignedDispatches: rows.filter((row) => row.status === 'reassigned').map(mapDispatch),
  })
}

async function handleLog(auth: AuthenticatedContext, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const text = requiredString(body, 'text')
  if (!incidentId || !text) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId and text are required to append a field log.')
  }

  // Appended under a row lock by the RPC; the author is the caller's profile name.
  const result = await callDispatchRpc(auth, 'sena_append_field_log', {
    p_incident_id: incidentId,
    p_text: text,
    p_expected_order_id: requiredString(body, 'expectedOrderId') || null,
  })
  sendJson(res, 200, { entry: result.entry })
}

async function handleDispatch(auth: AuthenticatedContext, req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const unitId = requiredString(body, 'unitId')
  const missionBrief = requiredString(body, 'missionBrief')
  const priority = typeof body.priority === 'string' ? body.priority : 'high'
  if (!incidentId || !unitId || !missionBrief) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId, unitId, and missionBrief are required.')
  }

  // The dispatcher's name is taken from their profile inside the RPC; a client-supplied
  // assignedBy label is no longer trusted.
  // An Idempotency-Key is required: a retry returns the first order (or the first refusal)
  // instead of dispatching again, and the dataset mode stops a live screen dispatching test
  // or replay records. Concurrent dispatches are serialised by the row locks and unique
  // indexes in sena_commit_assignment.
  const key = readIdempotencyKey(req, body)
  if (!key.ok) throw new SenaRequestError(400, key.code, key.message)
  const result = await callDispatchRpc(auth, 'ops_dispatch', {
    p_idempotency_key: key.key,
    p_incident_id: incidentId,
    p_unit_id: unitId,
    p_priority: priority,
    p_mission_brief: missionBrief,
    p_dataset_mode: typeof body.datasetMode === 'string' ? body.datasetMode : 'live_demo',
  })
  // The RPC advances the SANKET report in the same transaction, so there is nothing
  // left to sync here. warnings stays in the response for client compatibility.
  markReplay(res, result.replayed === true, result.requestHash)
  sendJson(res, result.replayed === true ? 200 : 201, {
    order: mapDispatch(result.order as DbDispatchRow),
    incidentStatus: result.incidentStatus,
    replayed: result.replayed === true,
    warnings: [] as SenaWarning[],
  })
}

/**
 * A person stands down an active dispatch with a reason. Idempotent (Idempotency-Key) and
 * dataset-checked; the unit is released and the report returns to review in one transaction.
 */
async function handleCancel(auth: AuthenticatedContext, req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const expectedOrderId = requiredString(body, 'expectedOrderId')
  const reason = requiredString(body, 'reason')
  if (!incidentId || !expectedOrderId || !reason) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId, expectedOrderId and reason are required.')
  }
  const key = readIdempotencyKey(req, body)
  if (!key.ok) throw new SenaRequestError(400, key.code, key.message)
  const result = await callDispatchRpc(auth, 'ops_cancel_dispatch', {
    p_idempotency_key: key.key,
    p_incident_id: incidentId,
    p_expected_order_id: expectedOrderId,
    p_reason: reason,
    p_dataset_mode: typeof body.datasetMode === 'string' ? body.datasetMode : 'live_demo',
  })
  markReplay(res, result.replayed === true, result.requestHash)
  sendJson(res, 200, {
    order: mapDispatch(result.order as DbDispatchRow),
    incidentStatus: result.incidentStatus,
    replayed: result.replayed === true,
  })
}

async function handleReassign(auth: AuthenticatedContext, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const expectedOrderId = requiredString(body, 'expectedOrderId')
  const newUnitId = requiredString(body, 'newUnitId')
  const reason = requiredString(body, 'reason')
  const missionBrief = requiredString(body, 'missionBrief')
  if (!incidentId || !expectedOrderId || !newUnitId) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId, expectedOrderId, and newUnitId are required.')
  }

  const result = await callDispatchRpc(auth, 'sena_reassign_unit', {
    p_incident_id: incidentId,
    p_expected_order_id: expectedOrderId,
    p_new_unit_id: newUnitId,
    p_reason: reason,
    p_mission_brief: missionBrief || null,
  })
  sendJson(res, 200, {
    order: mapDispatch(result.order as DbDispatchRow),
    previousOrder: mapDispatch(result.previousOrder as DbDispatchRow),
  })
}

async function handleStage(auth: AuthenticatedContext, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const status = requiredString(body, 'status')
  const note = requiredString(body, 'note')
  const outcomeInput =
    body.outcome && typeof body.outcome === 'object' ? (body.outcome as Record<string, unknown>) : null

  if (!incidentId || !status) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId and status are required.')
  }
  if (!OPERATOR_STAGES.has(status)) {
    throw new SenaRequestError(400, 'invalid_input', `Unsupported dispatch stage "${status}".`)
  }

  if (status === 'resolved') {
    // One transaction: order resolved, unit released, SANKET report resolved.
    const result = await callDispatchRpc(auth, 'sena_resolve_dispatch', {
      p_incident_id: incidentId,
      p_note: note || null,
      p_outcome: outcomeInput,
      p_expected_order_id: requiredString(body, 'expectedOrderId') || null,
    })
    sendJson(res, 200, {
      order: mapDispatch(result.order as DbDispatchRow),
      incidentStatus: result.incidentStatus,
      warnings: [] as SenaWarning[],
    })
    return
  }

  const result = await callDispatchRpc(auth, 'sena_update_dispatch_stage', {
    p_incident_id: incidentId,
    p_stage: status,
    p_note: note || null,
    p_expected_order_id: requiredString(body, 'expectedOrderId') || null,
  })
  sendJson(res, 200, { order: mapDispatch(result.order as DbDispatchRow), warnings: [] as SenaWarning[] })
}

export function createSenaHandler(authenticate: SenaAuthenticator = authenticateRequest) {
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!['GET', 'POST', 'PATCH'].includes(req.method || '')) {
      methodNotAllowed(res, ['GET', 'POST', 'PATCH'])
      return
    }

    const auth = await authenticate(req, res, ['helper', 'admin'])
    if (!auth) return

    try {
      if (req.method === 'GET') {
        await handleGet(auth, res)
        return
      }

      let body: Record<string, unknown>
      try {
        body = await readJsonBody<Record<string, unknown>>(req)
      } catch (error) {
        throw new SenaRequestError(
          400,
          'invalid_body',
          error instanceof Error ? error.message : 'Request body must be valid JSON.',
        )
      }

      if (req.method === 'POST') {
        const action = typeof body.action === 'string' ? body.action : 'dispatch'
        if (action === 'log') return await handleLog(auth, body, res)
        if (action === 'reassign') return await handleReassign(auth, body, res)
        if (action === 'cancel') return await handleCancel(auth, req, body, res)
        if (action === 'dispatch') return await handleDispatch(auth, req, body, res)
        throw new SenaRequestError(400, 'invalid_input', `Unknown SENA action "${action}".`)
      }

      await handleStage(auth, body, res)
    } catch (error) {
      if (error instanceof SenaRequestError) {
        if (error.replayed !== undefined) markReplay(res, error.replayed)
        sendJson(res, error.statusCode, {
          error: error.message,
          code: error.code,
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(error.replayed !== undefined ? { replayed: error.replayed } : {}),
        })
        return
      }
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : 'SENA backend operation failed.',
        code: 'internal_error',
      })
    }
  }
}

export default createSenaHandler()

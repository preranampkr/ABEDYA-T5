import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  authenticateRequest,
  methodNotAllowed,
  readJsonBody,
  sendJson,
  type ActiveUserRole,
  type AuthenticatedContext,
} from '../_lib/server.ts'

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
}

class SenaRequestError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly details?: unknown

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
  return new SenaRequestError(500, 'database_error', `SENA ${step} failed: ${error.message}`, {
    dbCode: error.code ?? null,
  })
}

function warningFrom(step: string, error: SupabaseErrorLike): SenaWarning {
  return { code: 'sanket_sync_failed', step, message: error.message }
}

async function callDispatchRpc(
  auth: AuthenticatedContext,
  fn: 'sena_commit_assignment' | 'sena_reassign_unit',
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
    throw new SenaRequestError(
      DISPATCH_ERROR_STATUS[code] ?? 400,
      code,
      result.message ?? 'Dispatch request was rejected.',
      result.details,
    )
  }
  return result
}

/**
 * Advances the SANKET report lifecycle after a committed dispatch. The dispatch itself is
 * already committed, so failures here are reported as warnings rather than discarded.
 */
async function syncSanketAfterDispatch(
  auth: AuthenticatedContext,
  incidentId: string,
  incidentStatus: string | undefined,
  order: DbDispatchRow,
): Promise<SenaWarning[]> {
  const warnings: SenaWarning[] = []
  let status = incidentStatus

  if (status === 'under_review') {
    const { error } = await auth.db.rpc('assign_sanket_report', {
      p_report_id: incidentId,
      p_helper_id: null,
      p_note: `Dispatched ${order.unit_name} under SENA order ${order.id}`,
    })
    if (error) {
      warnings.push(warningFrom('assign_sanket_report', error as SupabaseErrorLike))
      return warnings
    }
    status = 'assigned'
  }

  if (status === 'assigned') {
    const { error } = await auth.db.rpc('transition_sanket_report', {
      p_report_id: incidentId,
      p_to_status: 'in_progress',
      p_note: `SENA order ${order.id} active`,
    })
    if (error) warnings.push(warningFrom('transition_sanket_report', error as SupabaseErrorLike))
    return warnings
  }

  if (status === 'submitted' || status === 'incoming') {
    warnings.push({
      code: 'sanket_status_unchanged',
      step: 'assign_sanket_report',
      message: `SANKET report is "${status}"; it must be under review before it can be assigned, so its status was not advanced.`,
    })
  }
  return warnings
}

async function findCurrentOrder(auth: AuthenticatedContext, incidentId: string): Promise<DbDispatchRow | null> {
  const { data, error } = await auth.db
    .from('sena_dispatch_orders')
    .select('*')
    .eq('incident_id', incidentId)
    .neq('status', 'reassigned')
    .order('dispatched_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw databaseError('dispatch lookup', error as SupabaseErrorLike)
  return (data as DbDispatchRow | null) ?? null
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
  const by = requiredString(body, 'by') || auth.displayName
  if (!incidentId || !text) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId and text are required to append a field log.')
  }

  const row = await findCurrentOrder(auth, incidentId)
  if (!row) throw new SenaRequestError(404, 'no_active_dispatch', `No dispatch order found for ${incidentId}.`)

  const nextEntry = {
    id: `${row.id}-log-${(row.field_logs?.length ?? 0) + 1}`,
    at: new Date().toISOString(),
    by,
    text,
    stage: row.status,
  }
  const { error } = await auth.db
    .from('sena_dispatch_orders')
    .update({ field_logs: [...(row.field_logs ?? []), nextEntry], updated_at: nextEntry.at })
    .eq('id', row.id)
  if (error) throw databaseError('field log update', error as SupabaseErrorLike)
  sendJson(res, 200, { entry: nextEntry })
}

async function handleDispatch(auth: AuthenticatedContext, body: Record<string, unknown>, res: ServerResponse) {
  const incidentId = requiredString(body, 'incidentId')
  const unitId = requiredString(body, 'unitId')
  const missionBrief = requiredString(body, 'missionBrief')
  const priority = typeof body.priority === 'string' ? body.priority : 'high'
  if (!incidentId || !unitId || !missionBrief) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId, unitId, and missionBrief are required.')
  }

  // The dispatcher's name is taken from their profile inside the RPC; a client-supplied
  // assignedBy label is no longer trusted.
  const result = await callDispatchRpc(auth, 'sena_commit_assignment', {
    p_incident_id: incidentId,
    p_unit_id: unitId,
    p_priority: priority,
    p_mission_brief: missionBrief,
  })
  const order = result.order as DbDispatchRow
  const warnings = await syncSanketAfterDispatch(auth, incidentId, result.incidentStatus, order)
  sendJson(res, 201, { order: mapDispatch(order), warnings })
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
  const updatedBy = requiredString(body, 'updatedBy') || auth.displayName
  const outcomeInput =
    body.outcome && typeof body.outcome === 'object' ? (body.outcome as Record<string, unknown>) : null

  if (!incidentId || !status) {
    throw new SenaRequestError(400, 'invalid_input', 'incidentId and status are required.')
  }
  if (!OPERATOR_STAGES.has(status)) {
    throw new SenaRequestError(400, 'invalid_input', `Unsupported dispatch stage "${status}".`)
  }

  const row = await findCurrentOrder(auth, incidentId)
  if (!row) throw new SenaRequestError(404, 'no_active_dispatch', `No dispatch found for incident ${incidentId}.`)

  const now = new Date().toISOString()
  const logEntry = {
    id: `${row.id}-log-${(row.field_logs?.length ?? 0) + 1}`,
    at: now,
    by: updatedBy,
    text: note || `Stage transitioned to ${status}`,
    stage: status,
  }
  const nextOutcome =
    status === 'resolved'
      ? {
          rescuedCount: typeof outcomeInput?.rescuedCount === 'number' ? outcomeInput.rescuedCount : 0,
          assistedCount: typeof outcomeInput?.assistedCount === 'number' ? outcomeInput.assistedCount : 0,
          notes: (typeof outcomeInput?.notes === 'string' && outcomeInput.notes.trim()) || note,
          completedAt: now,
        }
      : row.outcome

  const { data: updated, error: updateErr } = await auth.db
    .from('sena_dispatch_orders')
    .update({
      status,
      updated_at: now,
      field_logs: [...(row.field_logs ?? []), logEntry],
      outcome: nextOutcome,
    })
    .eq('id', row.id)
    .select()
    .single()
  if (updateErr) throw databaseError('stage update', updateErr as SupabaseErrorLike)

  const warnings: SenaWarning[] = []
  if (status === 'resolved') {
    const { error: unitErr } = await auth.db
      .from('sena_response_units')
      .update({ status: 'available', assigned_incident_id: null, updated_at: now })
      .eq('id', row.unit_id)
      .eq('assigned_incident_id', incidentId)
    if (unitErr) {
      warnings.push({ code: 'unit_release_failed', step: 'unit release', message: unitErr.message })
    }

    const { error: transitionErr } = await auth.db.rpc('transition_sanket_report', {
      p_report_id: incidentId,
      p_to_status: 'resolved',
      p_note: note || 'Mission resolved by SENA',
    })
    if (transitionErr) warnings.push(warningFrom('transition_sanket_report', transitionErr as SupabaseErrorLike))
  }

  sendJson(res, 200, { order: mapDispatch(updated as DbDispatchRow), warnings })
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
        if (action === 'dispatch') return await handleDispatch(auth, body, res)
        throw new SenaRequestError(400, 'invalid_input', `Unknown SENA action "${action}".`)
      }

      await handleStage(auth, body, res)
    } catch (error) {
      if (error instanceof SenaRequestError) {
        sendJson(res, error.statusCode, {
          error: error.message,
          code: error.code,
          ...(error.details !== undefined ? { details: error.details } : {}),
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

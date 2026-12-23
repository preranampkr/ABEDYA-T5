import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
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

// Companion app API: citizens (victim mode) submit and track reports; helpers
// (helper mode) report field status and supplies. Every write is idempotent
// (Idempotency-Key header, payload hash checked in the database) and goes through
// security-definer RPCs that check roles, datasets and locks themselves.

type Authenticator = (
  req: IncomingMessage,
  res: ServerResponse,
  allowedRoles?: ActiveUserRole[],
) => Promise<AuthenticatedContext | null>

interface Outcome {
  ok?: boolean
  code?: string
  message?: string
  replayed?: boolean
  requestHash?: string
  details?: unknown
  [key: string]: unknown
}

export const COMPANION_STATUS_BY_CODE: Record<string, number> = {
  not_authenticated: 401,
  forbidden: 403,
  not_assigned: 403,
  invalid_input: 400,
  invalid_report: 422,
  reserved_label: 422,
  idempotency_key_required: 400,
  invalid_idempotency_key: 400,
  incident_not_found: 404,
  idempotency_key_reused: 409,
  dataset_mismatch: 409,
  stale_order: 409,
  stale_supplies: 409,
  no_active_dispatch: 409,
  order_closed: 409,
  simulation_not_running: 409,
  race_check_disabled: 403,
  already_claimed: 409,
  rate_limited: 429,
}

/** The race check only runs where the server opts in; it is off unless this is set. */
export const RACE_SCENARIO = 'Race and dedup check'
export function raceCheckEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ABHEDYA_ENABLE_RACE_CHECK === 'simulation'
}

const DATASET_MODES = new Set(['live_demo', 'replay', 'qa'])
const datasetMode = (value: unknown) => (typeof value === 'string' && DATASET_MODES.has(value) ? value : 'live_demo')

function fail(res: ServerResponse, status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  sendJson(res, status, { error: message, code, ...extra })
}

async function rpc(db: SupabaseClient, fn: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, args)
  return { data: data as Outcome | Outcome[] | null, error }
}

/** Sends an idempotent mutation's outcome: 201 when created, 200 when replayed, mapped codes on refusal. */
function sendMutation(res: ServerResponse, outcome: Outcome | null) {
  if (!outcome || typeof outcome !== 'object') {
    fail(res, 502, 'invalid_database_response', 'The database returned an unexpected response.')
    return
  }
  if (typeof outcome.replayed === 'boolean') markReplay(res, outcome.replayed, outcome.requestHash)
  if (outcome.ok === false) {
    const retryAfter = (outcome.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds
    if (outcome.code === 'rate_limited' && typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter))
    sendJson(res, COMPANION_STATUS_BY_CODE[outcome.code ?? ''] ?? 422, {
      error: outcome.message ?? outcome.code, code: outcome.code,
      ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      ...(typeof outcome.replayed === 'boolean' ? { replayed: outcome.replayed } : {}),
    })
    return
  }
  sendJson(res, outcome.replayed ? 200 : 201, outcome)
}

async function sendRead(res: ServerResponse, db: SupabaseClient, fn: string, args: Record<string, unknown>, wrap: string) {
  const { data, error } = await rpc(db, fn, args)
  if (error) {
    const denied = error.code === '42501' || /access is required|account is required/i.test(error.message)
    fail(res, denied ? 403 : 500, denied ? 'forbidden' : 'database_error', denied ? error.message : 'The request could not be completed.')
    return
  }
  sendJson(res, 200, { [wrap]: data })
}

async function handleGet(ctx: AuthenticatedContext, req: IncomingMessage, res: ServerResponse) {
  const q = getQueryUrl(req).searchParams
  const num = (key: string) => (q.get(key) === null || q.get(key) === '' ? null : Number(q.get(key)))
  switch (q.get('view')) {
    case 'status':
      return sendRead(res, ctx.db, 'companion_service_status', {}, 'status')
    case 'health':
      if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
      return sendRead(res, ctx.db, 'ops_system_health', {}, 'health')
    case 'context': {
      const lat = num('lat')
      const lng = num('lng')
      return sendRead(res, ctx.db, 'companion_area_context', {
        p_latitude: Number.isFinite(lat) ? lat : null,
        p_longitude: Number.isFinite(lng) ? lng : null,
        p_locality: q.get('locality') ?? '',
        p_district: q.get('district') ?? '',
        p_radius_km: num('radiusKm') ?? 2,
        p_window_hours: num('windowHours') ?? 24,
      }, 'context')
    }
    case 'my-reports':
      if (ctx.role !== 'victim') return fail(res, 403, 'forbidden', 'Citizen access is required.')
      return sendRead(res, ctx.db, 'companion_my_reports', {}, 'reports')
    case 'notifications':
      // In-app notifications about the citizen's own reports (row security limits them to the caller).
      if (ctx.role !== 'victim') return fail(res, 403, 'forbidden', 'Citizen access is required.')
      return sendRead(res, ctx.db, 'companion_my_notifications', { p_limit: num('limit') ?? 50 }, 'notifications')
    case 'questions':
      // NIRIKSHA's questions about the citizen's own reports when another report contradicts them.
      if (ctx.role !== 'victim') return fail(res, 403, 'forbidden', 'Citizen access is required.')
      return sendRead(res, ctx.db, 'companion_my_clarifications', {}, 'questions')
    case 'assignments':
      if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
      return sendRead(res, ctx.db, 'companion_my_assignments', { p_dataset_mode: datasetMode(q.get('mode')) }, 'assignments')
    case 'evidence': {
      // Read-only evidence for the assigned responder (or an admin); no reporter contact details.
      if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
      const { data, error } = await rpc(ctx.db, 'companion_incident_evidence', { p_report_id: q.get('reportId') ?? '', p_dataset_mode: datasetMode(q.get('mode')) })
      if (error) return fail(res, 500, 'database_error', 'The request could not be completed.')
      const out = data as { ok?: boolean; code?: string; message?: string }
      if (out?.ok === false) return fail(res, out.code === 'not_assigned' ? 403 : out.code === 'incident_not_found' ? 404 : 409, out.code ?? 'refused', out.message ?? 'Refused.')
      return sendJson(res, 200, { evidence: data })
    }
    case 'open-incidents':
      if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
      return sendRead(res, ctx.db, 'companion_open_incidents', { p_dataset_mode: datasetMode(q.get('mode')) }, 'incidents')
    case 'race':
      return sendJson(res, 200, { enabled: ctx.role === 'admin' && raceCheckEnabled() })
    default:
      return fail(res, 400, 'invalid_input', 'Unknown view. Use status, health, context, my-reports, notifications, assignments, evidence, open-incidents or race.')
  }
}

async function handleReport(ctx: AuthenticatedContext, req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) {
  const key = readIdempotencyKey(req, body)
  if (!key.ok) return fail(res, 400, key.code, key.message)
  const simulationRunId = typeof body.simulationRunId === 'string' ? body.simulationRunId : null
  if (simulationRunId && (ctx.role !== 'admin' || !raceCheckEnabled())) {
    return fail(res, 403, 'race_check_disabled', 'Simulated reports are only accepted while the race check is enabled.')
  }
  const { data, error } = await rpc(ctx.db, 'ops_submit_report', {
    p_idempotency_key: key.key,
    p_report: body.report && typeof body.report === 'object' ? body.report : null,
    p_simulation_run_id: simulationRunId,
  })
  if (error) return fail(res, 500, 'database_error', 'The report could not be stored.')
  sendMutation(res, data as Outcome)
}

async function handleFieldUpdate(ctx: AuthenticatedContext, req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) {
  if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
  const key = readIdempotencyKey(req, body)
  if (!key.ok) return fail(res, 400, key.code, key.message)
  const int = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : null)
  const { data, error } = await rpc(ctx.db, 'ops_field_update', {
    p_idempotency_key: key.key,
    p_incident_id: typeof body.incidentId === 'string' ? body.incidentId : null,
    p_expected_order_id: typeof body.expectedOrderId === 'string' ? body.expectedOrderId : null,
    p_status: typeof body.status === 'string' ? body.status : null,
    p_note: typeof body.note === 'string' ? body.note : null,
    p_rescued_count: int(body.rescuedCount),
    p_supplies: body.supplies && typeof body.supplies === 'object' ? body.supplies : null,
    p_expected_supplies_version: int(body.expectedSuppliesVersion),
    p_dataset_mode: datasetMode(body.datasetMode),
  })
  if (error) return fail(res, 500, 'database_error', 'The field update could not be stored.')
  sendMutation(res, data as Outcome)
}

async function handleClaim(ctx: AuthenticatedContext, req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) {
  if (ctx.role === 'victim') return fail(res, 403, 'forbidden', 'Responder access is required.')
  const key = readIdempotencyKey(req, body)
  if (!key.ok) return fail(res, 400, key.code, key.message)
  const { data, error } = await rpc(ctx.db, 'companion_claim_incident', {
    p_idempotency_key: key.key,
    p_report_id: typeof body.reportId === 'string' ? body.reportId : null,
    p_dataset_mode: datasetMode(body.datasetMode),
  })
  if (error) return fail(res, 500, 'database_error', 'The claim could not be stored.')
  sendMutation(res, data as Outcome)
}

/**
 * Race check fixtures, in their own simulation run: three simulated units and two
 * verified simulated incidents. Service role, admins only, and only where
 * ABHEDYA_ENABLE_RACE_CHECK=simulation is set on the server.
 */
async function handleRaceSetup(ctx: AuthenticatedContext, res: ServerResponse) {
  const run = await ctx.adminDb.rpc('sim_start_run', { p_scenario: RACE_SCENARIO, p_started_by: ctx.userId })
  if (run.error || typeof run.data !== 'string') return fail(res, 500, 'database_error', 'The simulation run could not be started.')
  const runId = run.data
  const location = { label: 'Udupi race-check base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.3409, longitude: 74.7421 }
  const units: string[] = []
  for (const name of ['Race unit A', 'Race unit B', 'Race unit C']) {
    const unit = await ctx.adminDb.rpc('sim_create_unit', {
      p_run_id: runId, p_unit: { name, agency: 'SDRF', callSign: name.slice(-1), capabilities: ['water_rescue'], personnelCount: 4, location },
    })
    if (unit.error) return fail(res, 500, 'database_error', 'A simulated unit could not be created.')
    units.push(unit.data as string)
  }
  const incidents: string[] = []
  for (const summary of ['Race check: storm of retries', 'Race check: competing dispatches']) {
    const incident = await ctx.adminDb.rpc('sim_create_incident', {
      p_run_id: runId, p_owner_id: ctx.userId,
      p_report: { reportType: 'sos', category: 'flooding', urgency: 'high', summary, location, assistanceNeeds: ['rescue'] },
    })
    if (incident.error) return fail(res, 500, 'database_error', 'A simulated incident could not be created.')
    // Verified by the administrator through their own client, as a person would.
    const verified = await ctx.db.rpc('record_medha_review', { p_report_id: incident.data, p_action: 'verified', p_note: 'Race check fixture' })
    if (verified.error) return fail(res, 500, 'database_error', 'A simulated incident could not be verified.')
    incidents.push(incident.data as string)
  }
  sendJson(res, 201, { runId, units, incidents, location })
}

async function handleRaceTeardown(ctx: AuthenticatedContext, body: Record<string, unknown>, res: ServerResponse) {
  const runId = typeof body.runId === 'string' ? body.runId : ''
  const scenario = await ctx.adminDb.rpc('ops_simulation_scenario', { p_run_id: runId })
  if (scenario.error || scenario.data !== RACE_SCENARIO) {
    return fail(res, 409, 'not_a_race_run', 'Only a race check run can be ended here.')
  }
  const ended = await ctx.adminDb.rpc('sim_end_run', { p_run_id: runId, p_status: 'completed' })
  if (ended.error) return fail(res, 500, 'database_error', 'The run could not be ended.')
  sendJson(res, 200, { ok: true, runId })
}

export function createCompanionHandler(authenticate: Authenticator = authenticateRequest) {
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!['GET', 'POST'].includes(req.method || '')) {
      methodNotAllowed(res, ['GET', 'POST'])
      return
    }
    const ctx = await authenticate(req, res, ['victim', 'helper', 'admin'])
    if (!ctx) return
    try {
      if (req.method === 'GET') return await handleGet(ctx, req, res)

      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        return fail(res, 400, 'invalid_input', error instanceof Error ? error.message : 'Invalid JSON body.')
      }
      switch (body.action) {
        case 'report':
          return await handleReport(ctx, req, body, res)
        case 'field_update':
          return await handleFieldUpdate(ctx, req, body, res)
        case 'claim':
          return await handleClaim(ctx, req, body, res)
        case 'mark_read': {
          if (ctx.role !== 'victim') return fail(res, 403, 'forbidden', 'Citizen access is required.')
          const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is number => Number.isInteger(id)) : null
          if (Array.isArray(body.ids) && ids?.length !== body.ids.length) return fail(res, 400, 'invalid_input', 'ids must be notification numbers.')
          return await sendRead(res, ctx.db, 'companion_mark_notifications_read', { p_ids: ids }, 'result')
        }
        case 'answer': {
          // The answer is shown to the officer; it never changes a match, a score or a dispatch.
          if (ctx.role !== 'victim') return fail(res, 403, 'forbidden', 'Citizen access is required.')
          if (!Number.isInteger(body.id) || !['yes', 'no', 'unsure'].includes(String(body.answer))) return fail(res, 400, 'invalid_input', 'Give a question id and the answer yes, no or unsure.')
          return await sendRead(res, ctx.db, 'companion_answer_clarification', { p_id: body.id, p_answer: body.answer }, 'result')
        }
        case 'race_setup':
        case 'race_teardown':
          if (ctx.role !== 'admin') return fail(res, 403, 'forbidden', 'Only administrators can run the race check.')
          if (!raceCheckEnabled()) {
            return fail(res, 403, 'race_check_disabled', 'The race check is disabled on this server. It runs only where ABHEDYA_ENABLE_RACE_CHECK=simulation is set.')
          }
          return body.action === 'race_setup' ? await handleRaceSetup(ctx, res) : await handleRaceTeardown(ctx, body, res)
        default:
          return fail(res, 400, 'invalid_input', 'Unknown action. Use report, claim, field_update, mark_read or answer.')
      }
    } catch (error) {
      fail(res, 500, 'internal_error', error instanceof Error ? error.message : 'Companion request failed.')
    }
  }
}

export default createCompanionHandler()

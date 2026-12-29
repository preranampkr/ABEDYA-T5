// Reads and writes for the operations workspace.
//
// Reads go through the signed-in user's own Supabase client, so row-level security
// and the staff-only RPCs decide what is visible. Writes use only existing authorised
// paths: the /api/agents and /api/sena endpoints, and RPCs that check roles themselves.
// Nothing here writes a table directly.
import { apiRequest } from '../../lib/apiClient'
import { supabase } from '../../lib/supabase'
import { latestAssessments, type AssessedEvent, type CalibrationReport, type CandidateClarification, type CheckinAnswer, type DatasetMode, type DecidedAction, type DismissalCategory, type IncidentHistory, type Priority, type ReportComparison, type Snapshot, type ThresholdProposal } from './model'

export class OpsError extends Error {
  code: string | undefined
  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

function client() {
  if (!supabase) throw new OpsError('Supabase is not configured for this environment.', 'not_configured')
  return supabase
}

type Section<K extends keyof Snapshot> = [K, PromiseLike<{ data: unknown; error: { message: string } | null }>]

const ACTION_COLUMNS = 'id, agent, action_type, target_id, args, rationale, simulated, simulation_run_id, correlation_id, resolved_mode, guard_results, status, result, error, executed_by_kind, decided_by, decided_at, decision_reason, created_at'

export interface LoadResult {
  snapshot: Snapshot
  errors: Partial<Record<keyof Snapshot, string>>
}

/** Loads every section independently: one failing section never hides the others. */
export async function loadSnapshot(mode: DatasetMode = 'live_demo'): Promise<LoadResult> {
  const db = client()
  const sections: Array<Section<keyof Snapshot>> = [
    ['reports', db.rpc('get_medha_incidents')],
    // medha_incident_analysis has no browser grant; the recorded assessment is read from its
    // incident.assessed events instead (same priority, score, confidence and algorithm).
    ['analyses', db.from('agent_events').select('aggregate_id, payload, created_at').eq('event_type', 'incident.assessed').order('id', { ascending: false }).limit(2000)],
    ['incidents', db.from('niriksha_incidents').select('*').order('created_at', { ascending: false })],
    ['memberships', db.from('niriksha_incident_reports').select('*').order('id')],
    ['candidates', db.from('niriksha_match_candidates').select('*').order('created_at', { ascending: false }).limit(300)],
    ['orders', db.from('sena_dispatch_orders').select('*').order('dispatched_at', { ascending: false })],
    ['links', db.from('niriksha_dispatch_links').select('order_id, incident_id, order_priority')],
    ['units', db.from('sena_response_units').select('*').order('id')],
    ['actions', db.from('agent_actions').select(ACTION_COLUMNS).order('created_at', { ascending: false }).limit(500)],
    ['events', db.from('agent_events').select('id, event_type, aggregate_type, aggregate_id, payload, correlation_id, simulation_run_id, created_at').order('id', { ascending: false }).limit(500)],
    ['messages', db.from('sandesh_messages').select('*').order('published_at', { ascending: false }).limit(300)],
    ['tasks', db.from('agent_tasks').select('id, agent, event_id, status, attempt, max_attempts, last_error, simulation_run_id, created_at, updated_at').order('id', { ascending: false }).limit(500)],
    ['agents', db.from('agent_registry').select('*').order('agent')],
    ['policies', db.from('execution_policies').select('*').order('action_type')],
    ['controls', db.from('autonomy_controls').select('global_mode_cap, reason, set_at').maybeSingle()],
    ['observations', db.from('niriksha_observations').select('*').order('observed_at', { ascending: false }).limit(100)],
    ['risks', db.from('niriksha_risk_assessments').select('*').order('assessed_at', { ascending: false }).limit(100)],
    ['runs', db.from('simulation_runs').select('*').order('started_at', { ascending: false }).limit(20)],
    ['situation', db.rpc('ops_situation_summary', { p_mode: mode, p_replay_run_id: null })],
    ['health', db.rpc('ops_system_health')],
    ['field', db.rpc('ops_field_activity', { p_limit: 300 })],
    ['unverified', db.rpc('ops_unverified_report_ids')],
    ['loose', db.rpc('ops_reports_without_incident', { p_dataset_mode: mode })],
    ['notified', db.rpc('ops_notified_messages')],
    ['dismissals', db.from('sanket_report_dismissals').select('*').order('dismissed_at', { ascending: false }).limit(300)],
    ['environment', db.from('niriksha_observations').select('*').not('kind', 'is', null).order('observed_at', { ascending: false }).limit(400)],
    ['envSources', db.from('env_source_status').select('*').order('source_id')],
    ['quietAreas', db.from('niriksha_quiet_areas').select('*').order('flagged_at', { ascending: false }).limit(50)],
  ]
  const settled = await Promise.allSettled(sections.map(([, query]) => query))
  const snapshot = {} as Record<keyof Snapshot, unknown>
  const errors: LoadResult['errors'] = {}
  settled.forEach((outcome, index) => {
    const key = sections[index][0]
    if (outcome.status === 'rejected') {
      snapshot[key] = null
      errors[key] = outcome.reason instanceof Error ? outcome.reason.message : 'Request failed.'
    } else if (outcome.value.error) {
      snapshot[key] = null
      errors[key] = outcome.value.error.message
    } else {
      snapshot[key] = outcome.value.data ?? (key === 'controls' || key === 'situation' || key === 'health' || key === 'field' ? null : [])
    }
  })
  if (Array.isArray(snapshot.analyses)) snapshot.analyses = latestAssessments(snapshot.analyses as AssessedEvent[])
  return { snapshot: snapshot as unknown as Snapshot, errors }
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

interface RpcOutcome { ok?: boolean; code?: string; message?: string; [key: string]: unknown }

/** For RPCs that report refusals as { ok: false, code, message } rather than errors. */
async function callOutcomeRpc(name: string, args: Record<string, unknown>): Promise<RpcOutcome> {
  const { data, error } = await client().rpc(name, args)
  if (error) throw new OpsError(error.message, error.code)
  const outcome = (data ?? {}) as RpcOutcome
  if (outcome.ok === false) throw new OpsError(outcome.message ?? humanise(outcome.code), outcome.code)
  return outcome
}

async function callRpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await client().rpc(name, args)
  if (error) throw new OpsError(error.message, error.code)
  return data
}

function humanise(code: string | undefined): string {
  return code ? code.replace(/_/g, ' ') : 'The request was refused.'
}

const requireReason = (reason: string, what = 'a reason') => {
  if (!reason.trim()) throw new OpsError(`Enter ${what} first.`, 'invalid_input')
  return reason.trim()
}

/** Sent with every approval and dispatch: a retry with the same key replays the first response. */
export interface MutationGuard { idempotencyKey: string; datasetMode: DatasetMode }

const guardedPost = (path: string, body: Record<string, unknown>, guard: MutationGuard) =>
  apiRequest(path, { method: 'POST', headers: { 'Idempotency-Key': guard.idempotencyKey }, body: JSON.stringify({ ...body, datasetMode: guard.datasetMode }) })

export const ops = {
  // Agent decisions and controls (the executor re-checks roles, guards and state).
  decideAction: (actionId: string, decision: 'approve' | 'reject', reason: string, guard: MutationGuard) =>
    guardedPost('/api/agents', { operation: 'decide', actionId, decision, reason: requireReason(reason) }, guard),
  cancelAction: (actionId: string, reason: string) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'cancel', actionId, reason: requireReason(reason) }) }),
  setPolicy: (actionType: string, modeReal: string, modeSimulated: string, reason: string) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'set_policy', actionType, modeReal, modeSimulated, reason: requireReason(reason) }) }),
  setCap: (mode: string, reason: string) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'set_cap', mode, reason: requireReason(reason) }) }),
  setAgentEnabled: (agent: string, enabled: boolean, reason: string) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'set_agent_enabled', agent, enabled, reason: requireReason(reason) }) }),
  /** Copies the live picture into a what-if simulation run and applies one change (administrators). */
  startWhatIf: (kind: string, params: Record<string, unknown>) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'whatif_start', kind, params }) }),
  endWhatIf: (runId: string) =>
    apiRequest('/api/agents', { method: 'POST', body: JSON.stringify({ operation: 'whatif_end', runId }) }),

  // RAKSHA (dispatch functions lock, validate and audit server-side).
  dispatch: (reportId: string, unitId: string, priority: Priority, missionBrief: string, guard: MutationGuard) =>
    guardedPost('/api/sena', { action: 'dispatch', incidentId: reportId, unitId, priority, missionBrief: requireReason(missionBrief, 'a mission brief') }, guard),
  /** Stand down an active dispatch with a reason (idempotent; the unit is released, the report returns to review). */
  cancelDispatch: (reportId: string, expectedOrderId: string, reason: string, guard: MutationGuard) =>
    guardedPost('/api/sena', { action: 'cancel', incidentId: reportId, expectedOrderId, reason: requireReason(reason) }, guard),
  reassign: (reportId: string, expectedOrderId: string, newUnitId: string, reason: string) =>
    apiRequest('/api/sena', { method: 'POST', body: JSON.stringify({ action: 'reassign', incidentId: reportId, expectedOrderId, newUnitId, reason: requireReason(reason) }) }),

  // TATPAR.
  reassess: (reportId: string) => callRpc('refresh_medha_analyses', { p_report_ids: [reportId] }),
  review: (reportId: string, action: 'verified' | 'request_information', note: string) =>
    callRpc('record_medha_review', { p_report_id: reportId, p_action: action, p_note: requireReason(note, 'a review note') }),
  overrideReportPriority: (reportId: string, priority: Priority, reason: string) =>
    callRpc('record_medha_priority_override', { p_report_id: reportId, p_override_priority: priority, p_reason: requireReason(reason) }),

  // NIRIKSHA helper decisions.
  /** Check-in answers for a quiet area (staff only, no contact details). */
  quietAreaCheckins: (areaId: number) => callRpc('niriksha_quiet_area_checkins', { p_area_id: areaId }) as Promise<CheckinAnswer[] | null>,
  /** Administrators: how long an area must be silent before NIRIKSHA flags it (5 to 240 min, audited). */
  setQuietWait: (minutes: number, reason: string) => callOutcomeRpc('set_quiet_area_wait', { p_minutes: minutes, p_reason: requireReason(reason) }),
  closeQuietArea: (areaId: number, reason: string) => callOutcomeRpc('niriksha_close_quiet_area', { p_area_id: areaId, p_reason: requireReason(reason) }),
  confirmMatch: (candidateId: number, note: string) => callOutcomeRpc('niriksha_confirm_match', { p_candidate_id: candidateId, p_note: requireReason(note, 'a note') }),
  rejectMatch: (candidateId: number, note: string) => callOutcomeRpc('niriksha_reject_match', { p_candidate_id: candidateId, p_note: requireReason(note, 'a note') }),
  unlinkReport: (reportId: string, reason: string) => callOutcomeRpc('niriksha_unlink_report', { p_report_id: reportId, p_reason: requireReason(reason) }),
  replacePrimary: (incidentId: string, reportId: string, reason: string) =>
    callOutcomeRpc('niriksha_replace_primary', { p_incident_id: incidentId, p_report_id: reportId, p_reason: requireReason(reason) }),
  setIncidentPriority: (incidentId: string, priority: Priority, reason: string) =>
    callOutcomeRpc('niriksha_set_incident_priority', { p_incident_id: incidentId, p_priority: priority, p_reason: requireReason(reason) }),

  // Incident history and NIRIKSHA analysis (read-only, staff).
  incidentHistory: (incidentId: string) => callRpc('ops_incident_history', { p_incident: incidentId }) as Promise<IncidentHistory | null>,
  refreshIncidentPicture: (incidentId: string) => callOutcomeRpc('ops_refresh_incident_picture', { p_incident: incidentId }),
  /** Every agent proposal a person has decided, for the earned-autonomy record (read through RLS). */
  decidedActions: async (): Promise<DecidedAction[]> => {
    const { data, error } = await client().from('agent_actions').select('action_type, status, simulation_run_id, target_id, decided_at')
      .not('decided_at', 'is', null).order('decided_at', { ascending: false }).limit(5000)
    if (error) throw new Error(error.message)
    return (data ?? []) as DecidedAction[]
  },
  /** What the reporters answered when NIRIKSHA asked them about a contradiction. Information only. */
  candidateClarifications: (candidateId: number) => callRpc('niriksha_candidate_clarifications', { p_candidate_id: candidateId }) as Promise<CandidateClarification[] | null>,
  candidateComparison: (candidateId: number) => callRpc('niriksha_candidate_comparison', { p_candidate_id: candidateId }) as Promise<ReportComparison | null>,
  /** How officers decided pairs (staff). Information only. */
  calibrationReport: () => callRpc('niriksha_calibration_report', {}) as Promise<CalibrationReport | null>,
  /** A threshold change the officer labels support, if any (admins). Never applies anything. */
  thresholdProposal: () => callRpc('niriksha_threshold_proposal', {}) as Promise<ThresholdProposal | null>,

  // Administrators: close a report that needs no response (no assignment or rescue is recorded).
  dismissReport: (reportId: string, category: DismissalCategory, reason: string, guard: MutationGuard) =>
    callOutcomeRpc('ops_dismiss_report', {
      p_idempotency_key: guard.idempotencyKey, p_report_id: reportId, p_category: category,
      p_reason: requireReason(reason), p_dataset_mode: guard.datasetMode,
    }),
}

// ---------------------------------------------------------------------------
// Administration (admin-only RPCs and the admin read policy on user_profiles)
// ---------------------------------------------------------------------------

export interface HelperApplication {
  id: string
  userId: string
  displayName: string | null
  phone: string | null
  organization: string
  applicationDetails: string
  status: 'pending' | 'approved' | 'rejected'
  reviewNote: string | null
  createdAt: string
}

export interface ProfileRow { id: string; role: string; account_status: string; display_name: string | null; created_at?: string }

export const admin = {
  listApplications: async () => ((await callRpc('admin_list_helper_requests', {})) ?? []) as HelperApplication[],
  reviewApplication: (requestId: string, decision: 'approved' | 'rejected', note: string) =>
    callRpc('admin_review_helper_request', { p_request_id: requestId, p_decision: decision, p_review_note: note.trim() || null }),
  listProfiles: async () => {
    const { data, error } = await client().from('user_profiles').select('id, role, account_status, display_name, created_at').order('created_at', { ascending: false })
    if (error) throw new OpsError(error.message, error.code)
    return (data ?? []) as ProfileRow[]
  },
}

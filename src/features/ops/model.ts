// Pure view-model for the operations workspace. No React, no network: everything
// here derives display state from rows the backend already returned, so it can be
// unit-tested and never re-implements agent decisions.

export type Priority = 'critical' | 'high' | 'medium' | 'low'
export type Scope = 'all' | 'real' | 'simulated'

export const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }

export interface ReportLocation {
  label: string | null
  locality: string | null
  taluk: string | null
  district: string | null
  latitude: number | null
  longitude: number | null
}

export interface AnalysisFactor { key: string; label: string; points: number; explanation: string }

/** A report as returned by get_medha_incidents (staff-only RPC). */
export interface ReportRow {
  id: string
  reportType: string
  category: string
  urgency: Priority
  status: string
  createdAt: string
  updatedAt: string
  location: ReportLocation
  assistanceNeeds: string[]
  summary: string
  details: string | null
  assignedTo: string | null
  provenance: { sourceMode: string; sourceLabel: string | null; note: string | null }
  originKind: string
  verificationStatus: string
  reportedImpacts?: { peopleAffected: number | null; reportedInjuries: number | null; vulnerablePeople: number | null; peopleTrapped: number | null }
  analysis?: { priority: Priority; score: number; confidence: number; factors: AnalysisFactor[]; unknownFactors?: AnalysisFactor[]; assessedAt: string; algorithmVersion: string; reviewRequired?: boolean; reviewReasons?: string[] } | null
  priorityOverride?: { priority: Priority; previousPriority: Priority | null; reason: string; at: string; by: string } | null
}

export interface StoredAnalysisRow {
  report_id: string
  algorithm_version: string
  suggested_priority: Priority
  score: number
  confidence: number
  factors: Record<string, unknown>
  assessed_at: string
}

export interface IncidentRow {
  id: string
  status: string
  primary_membership_id: number
  simulation_run_id: string | null
  priority_snapshot: Priority | null
  priority_version?: number
  created_by_kind: string
  created_at: string
  updated_at?: string
  merged_into?: string | null
  primary_review_reason?: string | null
}

export interface MembershipRow {
  id: number
  incident_id: string
  report_id: string
  role: 'primary' | 'linked'
  cause: string
  previous_membership_id: number | null
  linked_by_kind: string
  linked_by_label: string
  score: number | null
  reasons: unknown
  linked_at: string
  ended_at: string | null
  end_reason: string | null
}

export interface CandidateRow {
  id: number
  report_id: string
  incident_id: string
  matched_report_id: string | null
  score: number | null
  band: 'review' | 'possibly_related'
  reasons: unknown
  decision: 'pending' | 'confirmed' | 'rejected'
  reviewed_at: string | null
  review_note: string | null
  created_at: string
}

export interface OrderRow {
  id: string
  incident_id: string
  unit_id: string
  unit_name: string
  status: string
  priority: Priority
  mission_brief: string
  dispatched_at: string
  updated_at: string
  assigned_by: string
  assigned_by_id: string | null
  field_logs: Array<{ id: string; at: string; by: string; text: string; stage?: string }>
  released_at?: string | null
  superseded_by?: string | null
  reassignment_reason?: string | null
  cancelled_at?: string | null
  cancelled_by_label?: string | null
  cancellation_reason?: string | null
}

export interface LinkRow { order_id: string; incident_id: string; order_priority: Priority }

export interface UnitRow {
  id: string
  name: string
  agency: string
  call_sign: string | null
  status: string
  capabilities: string[]
  personnel_count: number | null
  assigned_incident_id: string | null
  current_location: { label?: string; locality?: string; latitude?: number; longitude?: number } | null
  base_location?: { label?: string; locality?: string; latitude?: number; longitude?: number } | null
  simulation_run_id?: string | null
  updated_at?: string
}

export interface GuardResult { guard: string; result: 'pass' | 'fail' | 'uncertain'; detail?: Record<string, unknown> }

export interface ActionRow {
  id: string
  agent: string
  action_type: string
  target_id: string
  args: Record<string, unknown>
  rationale: string | null
  simulated: boolean
  simulation_run_id: string | null
  correlation_id: string | null
  resolved_mode: string
  guard_results: GuardResult[]
  status: string
  result: Record<string, unknown> | null
  error: { code?: string; message?: string } | null
  executed_by_kind: 'agent' | 'human' | null
  decided_by?: string | null
  decided_at: string | null
  decision_reason: string | null
  created_at: string
}

export interface EventRow {
  id: number
  event_type: string
  aggregate_type?: string
  aggregate_id: string
  payload?: Record<string, unknown>
  correlation_id: string | null
  simulation_run_id: string | null
  created_at: string
}

export interface MessageRow {
  id: string
  audience: 'citizen' | 'public'
  report_id: string | null
  district: string | null
  language: string
  body: string
  composed_by: string
  simulation_run_id: string | null
  action_id: string | null
  incident_id: string | null
  source_event_id: number | null
  logical_key: string | null
  published_at: string
}

export interface TaskRow {
  id: number
  agent: string
  event_id: number
  status: string
  attempt: number
  max_attempts: number
  last_error: string | null
  simulation_run_id: string | null
  created_at: string
  updated_at: string
}

export interface AgentRow { agent: string; native_name: string; enabled: boolean; last_heartbeat_at: string | null; last_worker: string | null; responsibility?: string }
export interface PolicyRow { action_type: string; agent: string; description: string; mode_real: string; mode_simulated: string; consequential: boolean; approver_role: string; guards?: Record<string, unknown> }
export interface ControlsRow { global_mode_cap: string; reason: string | null; set_at: string }
export interface ObservationRow {
  id: string; source: string; district: string; latitude: number | null; longitude: number | null; observed_at: string; metrics: Record<string, unknown>; simulation_run_id: string | null
  /** Environmental feeds (null on older rows): observed, model_estimate, forecast or satellite_pass. */
  kind?: 'observed' | 'model_estimate' | 'forecast' | 'satellite_pass' | null
  source_id?: string | null; source_time?: string | null; valid_until?: string | null; confidence?: number | null
  area?: { bbox?: number[] } | null; attribution?: string | null
}
export interface EnvSourceRow {
  source_id: string; label: string; state: 'available' | 'stale' | 'unavailable' | 'requires_credentials' | 'not_implemented'
  checked_at: string; last_success_at: string | null; latest_data_time: string | null; message: string | null
  attribution: string | null; licence: string | null; requires: string | null
}
export interface RiskRow { id: string; observation_id: string; district: string; level: string; score: number; reasons: unknown; algorithm_version: string; simulation_run_id: string | null; assessed_at: string }
export interface SituationSummary {
  mode: string
  computedAt: string
  incidents: { open: number; critical: number; high: number; medium: number; low: number; unassessed: number }
  units: { total: number; available: number; deployed: number; maintenance: number }
  activeOrders: number
  pendingDecisions: number
  excluded: { testFixtures: number; simulation: number; live: number }
  invariant: { ok: boolean; unitsBalance: boolean; ordersWithinDeployed: boolean; unitsWithOrderNotDeployed: string[] }
}
export type AgentLiveness = 'healthy' | 'stale' | 'dead' | 'never' | 'disabled'
export interface SystemHealth {
  checkedAt: string
  ttl: { healthySeconds: number; deadSeconds: number }
  configuredCap: string | null
  /** The configured cap only while every enabled agent is healthy; otherwise degraded or manual. */
  effectiveMode: 'automatic' | 'supervised' | 'shadow' | 'degraded' | 'manual'
  automationLive: boolean
  reason: string | null
  agents: Array<{ agent: string; enabled: boolean; lastHeartbeatAt: string | null; lastWorker: string | null; ageSeconds: number | null; state: AgentLiveness }>
}
export interface SimulationRunRow { id: string; scenario: string; status: string; started_at: string; ended_at?: string | null; notes?: { whatif?: WhatIfNotes } | null }

/** simulation_runs.notes.whatif, written by sim_whatif_start. */
export interface WhatIfNotes {
  kind: 'new_critical_incident' | 'unit_unavailable' | 'contradicting_report'
  params: Record<string, unknown>
  copiedAt: string
  /** live unit id -> simulated unit id */
  units: Record<string, string>
  /** live primary report id -> simulated report id */
  reports: Record<string, string>
  /** simulated report id -> live incident id */
  incidents: Record<string, string>
  copiedOrders: number
  restedBusyUnits: number
  injected: Record<string, unknown>
}

/** Everything the workspace loads in one refresh. Sections that failed are null. */
/** A field report a helper sent from the companion app (public.ops_field_reports, append-only). */
export interface FieldReportRow {
  id: number
  incident_id: string
  order_id: string
  unit_id: string
  status: 'en_route' | 'on_scene' | 'rescued' | 'blocked' | 'supplies'
  note: string | null
  rescued_count: number | null
  supplies: Record<string, number> | null
  actor_id: string
  actor_label: string
  simulation_run_id: string | null
  created_at: string
}
export interface UnitSupplies { unitId: string; items: Record<string, number>; version: number; updatedAt: string }
export interface FieldActivity { reports: FieldReportRow[]; supplies: UnitSupplies[] }

/** NIRIKSHA quiet-area flag (public.niriksha_quiet_areas): information for a person, never proof of danger. */
export interface QuietAreaRow {
  id: number
  place_key: string
  locality: string
  district: string
  latest_report_id: string
  simulation_run_id: string | null
  status: 'open' | 'heard_from' | 'closed'
  status_reason: string | null
  status_at: string | null
  significance: 'high' | 'moderate' | 'low' | null
  significance_reasons: string[] | null
  flagged_at: string
  evidence: {
    reportIds: string[]
    reportCount: number
    lastReportAt: string
    quietMinutes: number
    lastKnownTrapped: number | null
    incidentIds: string[]
    incidentId: string
    risk: { level: string; kind: string | null; source: string; distanceKm: number | null } | null
    access: Array<{ kind: 'blocked_road_report' | 'team_blocked'; reportId?: string; unitId?: string; summary?: string; at: string }>
    unknown: string[]
    clearsWhen: string[]
  }
}
export interface CheckinAnswer { reportId: string; answer: 'yes' | 'no' | 'unsure' | null; askedAt: string; answeredAt: string | null }

export interface Snapshot {
  /** Quiet areas flagged by NIRIKSHA, newest first. */
  quietAreas: QuietAreaRow[] | null
  reports: ReportRow[] | null
  analyses: StoredAnalysisRow[] | null
  incidents: IncidentRow[] | null
  memberships: MembershipRow[] | null
  candidates: CandidateRow[] | null
  orders: OrderRow[] | null
  links: LinkRow[] | null
  units: UnitRow[] | null
  actions: ActionRow[] | null
  events: EventRow[] | null
  messages: MessageRow[] | null
  tasks: TaskRow[] | null
  agents: AgentRow[] | null
  policies: PolicyRow[] | null
  controls: ControlsRow | null
  observations: ObservationRow[] | null
  risks: RiskRow[] | null
  /** Environmental feed records (rows with a kind), newest first. */
  environment: ObservationRow[] | null
  envSources: EnvSourceRow[] | null
  runs: SimulationRunRow[] | null
  /** Server-computed figures for the current dataset mode (public.ops_situation_summary). */
  situation: SituationSummary | null
  /** Server-derived worker health (public.ops_system_health). */
  health: SystemHealth | null
  /** Field status and supplies reported by helpers (public.ops_field_activity). */
  field: FieldActivity | null
  /** Reports sent from anonymous (unverified-identity) sessions (public.ops_unverified_report_ids). */
  unverified: string[] | null
  /** Open citizen reports NIRIKSHA has not placed in an incident (public.ops_reports_without_incident). */
  loose: LooseReport[] | null
  /** Reports an administrator closed without a response (public.sanket_report_dismissals). */
  dismissals: DismissalRow[] | null
  /** SANDESH citizen messages that reached a citizen's in-app inbox (public.ops_notified_messages). */
  notified: Array<{ messageId: string; shownAt: string; read: boolean }> | null
}

/**
 * What actually happened to a SANDESH message, stated plainly. Citizen messages reach the
 * citizen's in-app inbox (never SMS or email); public advisories are only recorded.
 */
export function messageDelivery(m: { id: string; audience: string; simulation_run_id: string | null }, notified: Snapshot['notified']):
  { label: string; tone: 'ok' | 'neutral' | 'warn' } {
  if (m.audience !== 'citizen') return { label: 'Public advisory · recorded, not delivered', tone: 'warn' }
  if (m.simulation_run_id) return { label: 'Simulated · not shown to anyone', tone: 'neutral' }
  const shown = (notified ?? []).find((n) => n.messageId === m.id)
  if (shown) return { label: shown.read ? "In the citizen's app · read" : "In the citizen's app · not read yet", tone: 'ok' }
  if (notified === null) return { label: 'Recorded · delivery status unavailable', tone: 'neutral' }
  return { label: "Recorded · not in a citizen's app (sent before in-app notifications, or no account)", tone: 'warn' }
}

export type DismissalCategory = 'duplicate' | 'false_report' | 'test_record' | 'no_help_needed' | 'out_of_area' | 'other'
export const DISMISSAL_CATEGORIES: Array<[DismissalCategory, string]> = [
  ['duplicate', 'Duplicate of another report'],
  ['false_report', 'Could not be confirmed as real'],
  ['test_record', 'Test report'],
  ['no_help_needed', 'Help no longer needed'],
  ['out_of_area', 'Outside the service area'],
  ['other', 'Other'],
]
export const dismissalLabel = (category: string) => DISMISSAL_CATEGORIES.find(([c]) => c === category)?.[1] ?? category
/** What the reporter is told; the same wording as public.ops_dismissal_label on the server. */
export const REPORTER_DISMISSAL_TEXT: Record<DismissalCategory, string> = {
  duplicate: 'another report already covers the same emergency',
  false_report: 'the report could not be confirmed as a real emergency',
  test_record: 'it was a test report',
  no_help_needed: 'help is no longer needed',
  out_of_area: 'it is outside the area this service covers',
  other: 'the response team closed it',
}

export interface LooseReport {
  id: string
  summary: string
  category: string
  urgency: Priority
  status: string
  verification: string
  locality: string | null
  district: string | null
  createdAt: string
  dataset: 'live' | 'test_fixture' | 'simulation'
  unverifiedIdentity: boolean
}

export interface DismissalRow {
  report_id: string
  category: DismissalCategory
  reason: string
  previous_status: string
  incident_id: string | null
  incident_closed: boolean
  cancelled_action_ids: string[]
  dismissed_by_label: string
  dismissed_at: string
}

export const EMPTY_SNAPSHOT: Snapshot = {
  quietAreas: null, reports: null, analyses: null, incidents: null, memberships: null, candidates: null, orders: null, links: null,
  units: null, actions: null, events: null, messages: null, tasks: null, agents: null, policies: null,
  controls: null, observations: null, risks: null, environment: null, envSources: null, runs: null, situation: null, health: null, field: null, unverified: null, loose: null, dismissals: null, notified: null,
}

// ---------------------------------------------------------------------------
// Action status: a proposal is never presented as something that happened.
// ---------------------------------------------------------------------------

export type ActionPhase = 'done' | 'needs_decision' | 'proposed_only' | 'failed' | 'closed'

export const ACTION_STATUS: Record<string, { label: string; phase: ActionPhase }> = {
  executed: { label: 'Executed', phase: 'done' },
  awaiting_approval: { label: 'Awaiting approval', phase: 'needs_decision' },
  escalated: { label: 'Escalated to a person', phase: 'needs_decision' },
  shadowed: { label: 'Proposed only (shadow mode, not executed)', phase: 'proposed_only' },
  proposed: { label: 'Proposed, not executed', phase: 'proposed_only' },
  failed: { label: 'Failed', phase: 'failed' },
  rejected: { label: 'Rejected by a person', phase: 'closed' },
  cancelled: { label: 'Cancelled', phase: 'closed' },
}

export function actionStatus(status: string): { label: string; phase: ActionPhase } {
  return ACTION_STATUS[status] ?? { label: `Not executed (${status})`, phase: 'proposed_only' }
}

export const isPendingDecision = (action: Pick<ActionRow, 'status'>) => actionStatus(action.status).phase === 'needs_decision'

/** Report ids an action is about: its target plus any report ids in its arguments. */
export function actionReportIds(action: Pick<ActionRow, 'target_id' | 'args'>): string[] {
  const ids = new Set<string>([action.target_id])
  for (const key of ['reportId', 'newReportId', 'primaryReportId', 'overrideSupersededBy']) {
    const value = action.args?.[key]
    if (typeof value === 'string') ids.add(value)
  }
  return [...ids]
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

export interface IncidentMember {
  membership: MembershipRow
  report: ReportRow | null
  analysis: StoredAnalysisRow | null
}

export interface IncidentView {
  id: string
  row: IncidentRow
  simulated: boolean
  primary: IncidentMember | null
  members: IncidentMember[]
  history: MembershipRow[]
  priority: Priority | null
  status: string
  open: boolean
  orders: OrderRow[]
  activeOrder: OrderRow | null
  candidates: CandidateRow[]
  pendingDecisions: ActionRow[]
  actions: ActionRow[]
  messages: MessageRow[]
  location: ReportLocation | null
  lastActivityAt: string
}

const ACTIVE_ORDER = new Set(['pending_dispatch', 'dispatched', 'en_route', 'on_scene', 'operation_underway'])
export const isActiveOrder = (order: Pick<OrderRow, 'status'>) => ACTIVE_ORDER.has(order.status)

const latest = (...dates: Array<string | null | undefined>) =>
  dates.filter((d): d is string => !!d).sort().at(-1) ?? ''

export function buildIncidents(s: Snapshot): IncidentView[] {
  if (!s.incidents) return []
  const reports = new Map((s.reports ?? []).map((r) => [r.id, r]))
  const analyses = new Map((s.analyses ?? []).map((a) => [a.report_id, a]))
  const membershipsByIncident = groupBy(s.memberships ?? [], (m) => m.incident_id)
  const orderIncident = new Map((s.links ?? []).map((l) => [l.order_id, l.incident_id]))
  const ordersByIncident = groupBy((s.orders ?? []).filter((o) => orderIncident.has(o.id)), (o) => orderIncident.get(o.id)!)
  const candidatesByIncident = groupBy(s.candidates ?? [], (c) => c.incident_id)
  const candidatesByReport = groupBy(s.candidates ?? [], (c) => c.report_id)

  return s.incidents.map((row) => {
    const history = (membershipsByIncident.get(row.id) ?? []).slice().sort((a, b) => a.id - b.id)
    const members = history.filter((m) => !m.ended_at).map((membership) => ({
      membership,
      report: reports.get(membership.report_id) ?? null,
      analysis: analyses.get(membership.report_id) ?? null,
    }))
    const primary = members.find((m) => m.membership.id === row.primary_membership_id) ?? members.find((m) => m.membership.role === 'primary') ?? null
    const reportIds = new Set(members.map((m) => m.membership.report_id))
    const allReportIds = new Set(history.map((m) => m.report_id))
    const actions = (s.actions ?? []).filter((a) => a.target_id === row.id || a.args?.incidentId === row.id || actionReportIds(a).some((id) => reportIds.has(id)))
    const orders = (ordersByIncident.get(row.id) ?? []).slice().sort((a, b) => b.dispatched_at.localeCompare(a.dispatched_at))
    const messages = (s.messages ?? []).filter((m) => m.incident_id === row.id || (m.report_id !== null && allReportIds.has(m.report_id)))
    const candidates = [
      ...(candidatesByIncident.get(row.id) ?? []),
      ...[...reportIds].flatMap((id) => candidatesByReport.get(id) ?? []),
    ].filter((c, i, all) => all.findIndex((x) => x.id === c.id) === i)
    const primaryReport = primary?.report ?? null
    const status = row.status === 'open' && primaryReport && ['resolved', 'closed'].includes(primaryReport.status) ? primaryReport.status : row.status
    return {
      id: row.id,
      row,
      simulated: row.simulation_run_id !== null,
      primary,
      members,
      history,
      priority: row.priority_snapshot,
      status,
      open: status === 'open',
      orders,
      activeOrder: orders.find(isActiveOrder) ?? null,
      candidates,
      pendingDecisions: actions.filter(isPendingDecision),
      actions,
      messages,
      location: primaryReport?.location ?? null,
      lastActivityAt: latest(row.updated_at, row.created_at, ...members.map((m) => m.report?.updatedAt),
        ...orders.map((o) => o.updated_at), ...actions.map((a) => a.created_at), ...messages.map((m) => m.published_at)),
    }
  })
}

export function inScope(simulated: boolean, scope: Scope): boolean {
  return scope === 'all' || (scope === 'simulated') === simulated
}

/** Highest priority first, then most recent activity. */
export function compareIncidents(a: IncidentView, b: IncidentView): number {
  return (PRIORITY_RANK[b.priority ?? ''] ?? 0) - (PRIORITY_RANK[a.priority ?? ''] ?? 0)
    || b.lastActivityAt.localeCompare(a.lastActivityAt)
}

/** Simulation flag for a report, from its incident membership (reports RPCs do not return it). */
export function reportSimulation(s: Snapshot): Map<string, boolean> {
  const incidentSim = new Map((s.incidents ?? []).map((i) => [i.id, i.simulation_run_id !== null]))
  const out = new Map<string, boolean>()
  for (const m of s.memberships ?? []) out.set(m.report_id, incidentSim.get(m.incident_id) ?? false)
  for (const r of s.reports ?? []) {
    if (!out.has(r.id)) out.set(r.id, /simulat/i.test(`${r.provenance?.sourceLabel ?? ''} ${r.provenance?.note ?? ''}`))
  }
  return out
}

/** Which incident a report currently belongs to. */
export function incidentOfReport(s: Snapshot): Map<string, string> {
  return new Map((s.memberships ?? []).filter((m) => !m.ended_at).map((m) => [m.report_id, m.incident_id]))
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export type TimelineKind = 'report' | 'membership' | 'event' | 'action' | 'order' | 'field_log' | 'message'
  | 'decision' | 'status' | 'claim' | 'field' | 'dismissal' | 'notification' | 'picture'
export interface TimelineEntry {
  at: string
  kind: TimelineKind
  title: string
  detail: string | null
  actor: string | null
  tone: 'neutral' | 'good' | 'warn' | 'bad'
  simulated: boolean
  /** What came of it (e.g. executed, needs review, read). */
  outcome?: string | null
  /** Who approved, rejected or cancelled it, or that it is still waiting. */
  approval?: string | null
  /** The decision's stated reason. */
  reason?: string | null
  /** Why it failed, when it failed. */
  failure?: string | null
  /** The record it refers to (report, order or incident). */
  ref?: string | null
}

/** Server-assembled history (public.ops_incident_history). */
export interface HistoryItem {
  at: string
  kind: 'decision' | 'status' | 'claim' | 'field' | 'dismissal' | 'notification' | 'picture'
  ref: string | null
  actor: string | null
  title: string
  detail: string | null
  outcome?: string | null
  approval?: string | null
  reason?: string | null
  failure?: string | null
}
export interface PictureConflict { field: string; severity: 'hard' | 'soft'; statement: string; values: Array<{ reportId: string; value: unknown }> }
export interface IncidentPicture {
  incidentId: string
  summary: string
  reportCount: number
  reporterCount: number
  reports: Array<{ reportId: string; role: string; cause: string; linkedBy: string; score: number | null; whyLinked: string[]; verification: string; identityUnverified: boolean; createdAt: string }>
  commonFindings: string[]
  corroborated: Array<{ fact: string; reporters: number; reports: string[]; statement: string }>
  conflicts: PictureConflict[]
  unverifiedClaims: Array<{ claim: string; reports: string[]; statement: string }>
  missing: string[]
  /** Reports held for human review against this incident, with what they contradict. */
  pendingReviews?: Array<{ candidateId: number; reportId: string; matchedReportId: string; score: number | null; contradicts: boolean; conflicts: PictureConflict[] }>
  confidence: { value: number; factors: Array<{ factor: string; delta: number; explanation: string }> }
  reviewRequired: boolean
  reviewReasons: string[]
  computedAt: string
  cause: string
  versions: number
}
export interface IncidentHistory { incidentId: string; items: HistoryItem[]; picture: IncidentPicture | null }
export interface ReportComparison {
  agreements: string[]
  conflicts: PictureConflict[]
  hard: number
  soft: number
  incidentConflicts: PictureConflict[]
  /** NIRIKSHA's reading of the pair: corroborating, contradicting, unrelated or insufficient_evidence. */
  relationship?: { relationship: 'corroborating' | 'contradicting' | 'unrelated' | 'insufficient_evidence'; why: string; sharedTerms: number | null }
  /** NIRIKSHA's per-dimension verdicts, recomputed when the comparison is opened; null when unavailable. */
  dimensions?: {
    algorithm: string
    band: string
    items: DimensionVerdict[] | null
  } | null
}

export type DimensionName = 'place' | 'time' | 'people' | 'stage' | 'needs' | 'text'
export type Verdict = 'agrees' | 'compatible' | 'conflicts' | 'unknown'
export interface DimensionVerdict { dimension: DimensionName; verdict: Verdict; reason: string }

const HISTORY_TONE = (item: HistoryItem): TimelineEntry['tone'] => {
  if (item.failure || item.outcome === 'failed') return 'bad'
  if (item.kind === 'decision') return item.outcome === 'executed' ? 'good' : item.outcome === 'rejected' || item.outcome === 'cancelled' ? 'neutral' : 'warn'
  if (item.kind === 'picture') return item.outcome === 'needs review' ? 'warn' : 'neutral'
  if (item.kind === 'dismissal') return 'warn'
  if (item.kind === 'field' && /blocked/.test(item.title)) return 'warn'
  return 'neutral'
}

/**
 * The full timeline: the client-side records (reports, memberships, orders, SANDESH messages,
 * events) plus the server history (decisions with who decided, status changes, claims, field
 * reports, dismissals, citizen notifications, NIRIKSHA pictures). With the server history, its
 * decisions replace the client's plainer action entries.
 */
export function mergeTimeline(local: TimelineEntry[], history: IncidentHistory | null, simulated: boolean): TimelineEntry[] {
  if (!history) return local
  const server: TimelineEntry[] = history.items.map((item) => ({
    at: item.at, kind: item.kind, title: item.title, detail: item.detail, actor: item.actor, tone: HISTORY_TONE(item), simulated,
    outcome: item.outcome ?? null, approval: item.approval ?? null, reason: item.reason ?? null, failure: item.failure ?? null, ref: item.ref,
  }))
  return [...local.filter((e) => e.kind !== 'action'), ...server].sort((a, b) => b.at.localeCompare(a.at))
}

const EVENT_TITLE: Record<string, string> = {
  'incident.reported': 'Report received',
  'incident.consolidated': 'NIRIKSHA placed the report in an incident',
  'incident.assessed': 'TATPAR assessment recorded',
  'incident.verified': 'Report verified',
  'incident.primary_review_needed': 'Primary report needs review',
  'incident.primary_changed': 'Primary report changed',
  'incident.priority_changed': 'Incident priority changed',
  'dispatch.committed': 'Unit dispatched',
  'dispatch.stage_changed': 'Dispatch stage changed',
  'dispatch.resolved': 'Dispatch resolved',
}

export function eventTitle(type: string): string {
  return EVENT_TITLE[type] ?? type
}

export function buildTimeline(incident: IncidentView, events: EventRow[]): TimelineEntry[] {
  const ids = new Set([incident.id, ...incident.history.map((m) => m.report_id), ...incident.orders.map((o) => o.id)])
  const sim = incident.simulated
  const entries: TimelineEntry[] = []
  for (const m of incident.members) {
    if (m.report) entries.push({ at: m.report.createdAt, kind: 'report', title: `Report ${m.report.id} submitted`, detail: m.report.summary, actor: 'Citizen', tone: 'neutral', simulated: sim })
  }
  for (const m of incident.history) {
    const at = m.linked_at
    if (at) entries.push({ at, kind: 'membership', title: `${m.report_id} ${m.role === 'primary' ? 'is the primary report' : 'linked'} (${m.cause.replace('_', ' ')})`, detail: null, actor: m.linked_by_label, tone: 'neutral', simulated: sim })
    if (m.ended_at) entries.push({ at: m.ended_at, kind: 'membership', title: `${m.report_id} left the incident (${m.end_reason ?? 'ended'})`, detail: null, actor: null, tone: 'warn', simulated: sim })
  }
  for (const e of events) {
    if (!ids.has(e.aggregate_id) && !(typeof e.payload?.reportId === 'string' && ids.has(e.payload.reportId as string))) continue
    entries.push({ at: e.created_at, kind: 'event', title: eventTitle(e.event_type), detail: null, actor: null, tone: 'neutral', simulated: e.simulation_run_id !== null })
  }
  for (const a of incident.actions) {
    const st = actionStatus(a.status)
    entries.push({
      at: a.decided_at ?? a.created_at, kind: 'action', title: `${a.agent}: ${a.action_type} — ${st.label}`,
      detail: a.decision_reason ?? a.rationale, actor: a.executed_by_kind === 'human' ? 'Person' : a.agent,
      tone: st.phase === 'done' ? 'good' : st.phase === 'failed' ? 'bad' : st.phase === 'needs_decision' ? 'warn' : 'neutral', simulated: a.simulated,
    })
  }
  for (const o of incident.orders) {
    entries.push({ at: o.dispatched_at, kind: 'order', title: `${o.unit_name} assigned (${o.priority})`, detail: o.mission_brief, actor: o.assigned_by, tone: 'good', simulated: sim })
    if (o.cancelled_at) entries.push({ at: o.cancelled_at, kind: 'order', title: `Dispatch ${o.id} cancelled; ${o.unit_name} released`, detail: o.cancellation_reason ?? null, actor: o.cancelled_by_label ?? null, tone: 'warn', simulated: sim })
    for (const log of o.field_logs ?? []) entries.push({ at: log.at, kind: 'field_log', title: log.stage ? `Field update: ${log.stage.replace(/_/g, ' ')}` : 'Field log', detail: log.text, actor: log.by, tone: 'neutral', simulated: sim })
  }
  for (const m of incident.messages) {
    entries.push({ at: m.published_at, kind: 'message', title: m.audience === 'citizen' ? `SANDESH message recorded for ${m.report_id} (shown in the citizen's app; never emailed or texted)` : 'SANDESH public advisory recorded (not delivered)', detail: m.body, actor: m.composed_by === 'llm' ? 'SANDESH (LLM-composed)' : 'SANDESH (template)', tone: 'neutral', simulated: m.simulation_run_id !== null })
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at))
}

// ---------------------------------------------------------------------------
// Agents and freshness
// ---------------------------------------------------------------------------

export interface AgentSummary {
  agent: string
  nativeName: string
  enabled: boolean
  heartbeat: 'live' | 'stale' | 'never'
  lastHeartbeatAt: string | null
  pending: number
  running: number
  dead: number
  failedActions: number
  pendingDecisions: number
  lastAction: ActionRow | null
}

export const AGENT_ORDER = ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH'] as const

/**
 * Per-agent summary. Liveness comes from the server (ops_system_health) when it is
 * loaded; the fallback uses the same 30 s healthy TTL so the two never disagree.
 */
export function summariseAgents(s: Snapshot, now: number, liveWithinMs = 90_000): AgentSummary[] {
  const rows = new Map((s.agents ?? []).map((a) => [a.agent, a]))
  const server = new Map((s.health?.agents ?? []).map((a) => [a.agent, a.state]))
  return AGENT_ORDER.map((agent) => {
    const row = rows.get(agent)
    const tasks = (s.tasks ?? []).filter((t) => t.agent === agent)
    const actions = (s.actions ?? []).filter((a) => a.agent === agent)
    const beat = row?.last_heartbeat_at ? new Date(row.last_heartbeat_at).getTime() : null
    return {
      agent,
      nativeName: row?.native_name ?? '',
      enabled: row?.enabled ?? false,
      heartbeat: server.has(agent)
        ? (server.get(agent) === 'healthy' ? 'live' : server.get(agent) === 'never' ? 'never' : 'stale')
        : beat === null ? 'never' : now - beat <= liveWithinMs ? 'live' : 'stale',
      lastHeartbeatAt: row?.last_heartbeat_at ?? null,
      pending: tasks.filter((t) => t.status === 'pending').length,
      running: tasks.filter((t) => t.status === 'running').length,
      dead: tasks.filter((t) => t.status === 'dead').length,
      failedActions: actions.filter((a) => a.status === 'failed').length,
      pendingDecisions: actions.filter(isPendingDecision).length,
      lastAction: actions.slice().sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null,
    }
  })
}

export function ageLabel(iso: string | null | undefined, now: number): string {
  if (!iso) return 'never'
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`
  return `${Math.round(seconds / 86400)}d ago`
}

export function freshness(loadedAt: number | null, now: number, staleAfterMs = 90_000): 'loading' | 'fresh' | 'stale' {
  if (loadedAt === null) return 'loading'
  return now - loadedAt > staleAfterMs ? 'stale' : 'fresh'
}

/** Latest risk assessment per district. */
export function latestRiskByDistrict(risks: RiskRow[]): RiskRow[] {
  const byDistrict = new Map<string, RiskRow>()
  for (const r of risks) {
    const current = byDistrict.get(r.district)
    if (!current || r.assessed_at > current.assessed_at) byDistrict.set(r.district, r)
  }
  return [...byDistrict.values()].sort((a, b) => b.score - a.score)
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const k = key(item)
    const list = out.get(k)
    if (list) list.push(item)
    else out.set(k, [item])
  }
  return out
}

export interface AssessedEvent { aggregate_id: string; payload: Record<string, unknown> | null; created_at: string }

/** The newest incident.assessed event per report, as a recorded assessment. Events arrive newest first. */
export function latestAssessments(events: AssessedEvent[]): StoredAnalysisRow[] {
  const seen = new Set<string>()
  const out: StoredAnalysisRow[] = []
  for (const e of events) {
    const reportId = typeof e.payload?.reportId === 'string' ? e.payload.reportId : e.aggregate_id
    if (seen.has(reportId)) continue
    seen.add(reportId)
    out.push({
      report_id: reportId,
      algorithm_version: String(e.payload?.algorithmVersion ?? 'unknown'),
      suggested_priority: e.payload?.priority as Priority,
      score: Number(e.payload?.score),
      confidence: Number(e.payload?.confidence),
      factors: {},
      assessed_at: e.created_at,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Orchestration chamber: what each connection is really carrying. Nothing here
// infers activity: a link is "active" only when a recorded task or action
// happened inside the window.
// ---------------------------------------------------------------------------

export type AgentState = 'disabled' | 'offline' | 'working' | 'queued' | 'idle' | 'attention'

export interface ChamberTraffic {
  /** Recorded at. */
  at: string
  /** 'in': an event the orchestrator routed to the agent; 'out': a proposal the agent made. */
  direction: 'in' | 'out'
  label: string
  detail: string
  status: string
  simulated: boolean
}

export interface ChamberAgent {
  agent: string
  nativeName: string
  state: AgentState
  stateLabel: string
  currentTask: string | null
  heartbeat: AgentSummary['heartbeat']
  lastHeartbeatAt: string | null
  pending: number
  running: number
  dead: number
  failedActions: number
  gates: ActionRow[]
  traffic: ChamberTraffic[]
  recentIn: number
  recentOut: number
}

export interface ChamberStep { at: string; agent: string; label: string; status: string; pendingGate: boolean }

export interface ChamberState {
  agents: ChamberAgent[]
  workerRunning: boolean
  cap: string | null
  totals: { pending: number; running: number; dead: number; gates: number }
  latestChain: { correlationId: string; steps: ChamberStep[]; simulated: boolean } | null
  windowMinutes: number
}

const STATE_LABEL: Record<AgentState, string> = {
  disabled: 'Switched off by an administrator',
  offline: 'Not connected',
  working: 'Working',
  queued: 'Work waiting',
  idle: 'Ready',
  attention: 'Needs attention',
}

export function chamberState(s: Snapshot, now: number, scope: Scope = 'all', windowMinutes = 15): ChamberState {
  const since = new Date(now - windowMinutes * 60_000).toISOString()
  const summaries = summariseAgents(s, now)
  const events = new Map((s.events ?? []).map((e) => [e.id, e]))
  const tasks = (s.tasks ?? []).filter((t) => inScope(!!t.simulation_run_id, scope))
  const actions = (s.actions ?? []).filter((a) => inScope(a.simulated, scope))
  const workerRunning = summaries.some((a) => a.heartbeat === 'live')

  const agents = summaries.map((summary): ChamberAgent => {
    const mine = tasks.filter((t) => t.agent === summary.agent)
    const running = mine.filter((t) => t.status === 'running')
    const pending = mine.filter((t) => t.status === 'pending')
    const dead = mine.filter((t) => t.status === 'dead')
    const myActions = actions.filter((a) => a.agent === summary.agent)
    const gates = myActions.filter(isPendingDecision)
    const failed = myActions.filter((a) => a.status === 'failed').length

    let state: AgentState
    if (!summary.enabled) state = 'disabled'
    else if (summary.heartbeat !== 'live') state = 'offline'
    else if (dead.length > 0 || failed > 0) state = 'attention'
    else if (running.length > 0) state = 'working'
    else if (pending.length > 0) state = 'queued'
    else state = 'idle'

    const eventLabel = (eventId: number) => {
      const e = events.get(eventId)
      return e ? `${eventTitle(e.event_type)} · ${e.aggregate_id}` : `event #${eventId}`
    }
    let currentTask: string | null = null
    if (running[0]) currentTask = `Working on: ${eventLabel(running[0].event_id)}`
    else if (pending[0] && state !== 'offline') currentTask = `Up next: ${eventLabel(pending[pending.length - 1].event_id)}`
    else if (pending.length > 0) currentTask = `${pending.length} item${pending.length > 1 ? 's' : ''} waiting until the system reconnects`

    const traffic: ChamberTraffic[] = [
      ...mine.filter((t) => t.updated_at >= since).map((t) => ({
        at: t.updated_at, direction: 'in' as const, label: eventLabel(t.event_id),
        detail: `Task ${t.id} · attempt ${t.attempt}/${t.max_attempts}${t.last_error ? ` · ${t.last_error}` : ''}`,
        status: t.status, simulated: !!t.simulation_run_id,
      })),
      ...myActions.filter((a) => (a.decided_at ?? a.created_at) >= since).map((a) => ({
        at: a.decided_at ?? a.created_at, direction: 'out' as const, label: `${a.action_type} → ${a.target_id}`,
        detail: actionStatus(a.status).label, status: a.status, simulated: a.simulated,
      })),
    ].sort((a, b) => b.at.localeCompare(a.at))

    return {
      agent: summary.agent,
      nativeName: summary.nativeName,
      state,
      stateLabel: STATE_LABEL[state],
      currentTask,
      heartbeat: summary.heartbeat,
      lastHeartbeatAt: summary.lastHeartbeatAt,
      pending: pending.length,
      running: running.length,
      dead: dead.length,
      failedActions: failed,
      gates,
      traffic,
      recentIn: traffic.filter((t) => t.direction === 'in').length,
      recentOut: traffic.filter((t) => t.direction === 'out').length,
    }
  })

  // The most recent chain of work that shares a correlation id, in order.
  const latestAction = actions.slice().sort((a, b) => b.created_at.localeCompare(a.created_at)).find((a) => a.correlation_id)
  let latestChain: ChamberState['latestChain'] = null
  if (latestAction?.correlation_id) {
    const id = latestAction.correlation_id
    const steps = actions.filter((a) => a.correlation_id === id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((a) => ({ at: a.created_at, agent: a.agent, label: a.action_type, status: a.status, pendingGate: isPendingDecision(a) }))
    latestChain = { correlationId: id, steps, simulated: latestAction.simulated }
  }

  return {
    agents,
    workerRunning,
    cap: s.controls?.global_mode_cap ?? null,
    totals: {
      pending: agents.reduce((n, a) => n + a.pending, 0),
      running: agents.reduce((n, a) => n + a.running, 0),
      dead: agents.reduce((n, a) => n + a.dead, 0),
      gates: agents.reduce((n, a) => n + a.gates.length, 0),
    },
    latestChain,
    windowMinutes,
  }
}

// ---------------------------------------------------------------------------
// Dataset isolation (mirrors public.ops_dataset_of / ops_dataset_visible)
// ---------------------------------------------------------------------------

/** live_demo: live records only. replay: simulations only. qa: everything, including staging fixtures. */
export type DatasetMode = 'live_demo' | 'replay' | 'qa'
export type Dataset = 'live' | 'test_fixture' | 'simulation'

export const DATASET_MODES: DatasetMode[] = ['live_demo', 'replay', 'qa']

/** Same rule as public.ops_dataset_of: derived from the run id, the id and the label, never stored. */
export function datasetOf(simulationRunId: string | null | undefined, id: string | null | undefined, label: string | null | undefined): Dataset {
  if (simulationRunId) return 'simulation'
  const l = label ?? ''
  if ((id ?? '').startsWith('UNIT-STGTEST-') || l.startsWith('[STAGING TEST]') || l.startsWith('[STG]')) return 'test_fixture'
  return 'live'
}

/** The real/simulated scope each dataset mode implies. */
export function scopeOf(mode: DatasetMode): Scope {
  return mode === 'live_demo' ? 'real' : mode === 'replay' ? 'simulated' : 'all'
}

export interface Isolated { snapshot: Snapshot; hidden: { reports: number; units: number } }

/**
 * Removes staging validation fixtures, and everything that refers to them, from
 * a snapshot unless the screen is explicitly in QA mode. Simulated records are
 * separated afterwards by the scope (scopeOf). Applied once, at load, so no
 * screen can count or act on a fixture by accident.
 */
export function isolateSnapshot(s: Snapshot, mode: DatasetMode): Isolated {
  if (mode === 'qa') return { snapshot: s, hidden: { reports: 0, units: 0 } }
  const fixtureReports = new Set((s.reports ?? []).filter((r) => datasetOf(null, r.id, r.summary) === 'test_fixture').map((r) => r.id))
  const fixtureUnits = new Set((s.units ?? []).filter((u) => datasetOf(u.simulation_run_id, u.id, u.name) === 'test_fixture').map((u) => u.id))
  if (fixtureReports.size === 0 && fixtureUnits.size === 0) return { snapshot: s, hidden: { reports: 0, units: 0 } }

  const membershipReport = new Map((s.memberships ?? []).map((m) => [m.id, m.report_id]))
  const fixtureIncidents = new Set((s.incidents ?? [])
    .filter((i) => fixtureReports.has(membershipReport.get(i.primary_membership_id) ?? ''))
    .map((i) => i.id))
  const fixtureOrders = new Set((s.orders ?? [])
    .filter((o) => fixtureReports.has(o.incident_id) || fixtureUnits.has(o.unit_id))
    .map((o) => o.id))
  const touches = (id: string | null | undefined) => !!id && (fixtureReports.has(id) || fixtureIncidents.has(id) || fixtureUnits.has(id) || fixtureOrders.has(id))
  const fixtureEvents = new Set((s.events ?? []).filter((e) => touches(e.aggregate_id)).map((e) => e.id))
  const keep = <T,>(rows: T[] | null, drop: (row: T) => boolean) => (rows === null ? null : rows.filter((row) => !drop(row)))

  return {
    hidden: { reports: fixtureReports.size, units: fixtureUnits.size },
    snapshot: {
      ...s,
      reports: keep(s.reports, (r) => fixtureReports.has(r.id)),
      analyses: keep(s.analyses, (a) => fixtureReports.has(a.report_id)),
      incidents: keep(s.incidents, (i) => fixtureIncidents.has(i.id)),
      memberships: keep(s.memberships, (m) => fixtureReports.has(m.report_id) || fixtureIncidents.has(m.incident_id)),
      candidates: keep(s.candidates, (c) => fixtureReports.has(c.report_id) || touches(c.matched_report_id) || fixtureIncidents.has(c.incident_id)),
      orders: keep(s.orders, (o) => fixtureOrders.has(o.id)),
      links: keep(s.links, (l) => fixtureOrders.has(l.order_id) || fixtureIncidents.has(l.incident_id)),
      units: keep(s.units, (u) => fixtureUnits.has(u.id)),
      actions: keep(s.actions, (a) => touches(a.target_id) || touches(String((a.args as Record<string, unknown> | null)?.unitId ?? ''))),
      events: keep(s.events, (e) => fixtureEvents.has(e.id)),
      messages: keep(s.messages, (m) => touches(m.report_id)),
      tasks: keep(s.tasks, (t) => fixtureEvents.has(t.event_id)),
      field: s.field === null ? null : {
        reports: s.field.reports.filter((f) => !fixtureReports.has(f.incident_id) && !fixtureUnits.has(f.unit_id) && !fixtureOrders.has(f.order_id)),
        supplies: s.field.supplies.filter((u) => !fixtureUnits.has(u.unitId)),
      },
    },
  }
}

// ---------------------------------------------------------------------------
// Decision facts shown before a person commits
// ---------------------------------------------------------------------------

export type RangeFlag =
  | { kind: 'in_range'; km: number; limitKm: number }
  | { kind: 'out_of_range'; km: number; limitKm: number }
  | { kind: 'unknown'; limitKm: number | null }
  | { kind: 'no_unit' }

/** Distance and range of a RAKSHA dispatch proposal, from its args and the server's within_range guard. */
export function dispatchRange(action: Pick<ActionRow, 'action_type' | 'args' | 'guard_results'>): RangeFlag | null {
  if (action.action_type !== 'raksha.dispatch_unit') return null
  const args = (action.args ?? {}) as Record<string, unknown>
  if (!args.unitId) return { kind: 'no_unit' }
  const guard = (action.guard_results ?? []).find((g) => g.guard === 'within_range')
  const detail = (guard?.detail ?? {}) as { distanceKm?: number | null; maximumKm?: number | null }
  const limit = typeof detail.maximumKm === 'number' ? detail.maximumKm : null
  const km = typeof detail.distanceKm === 'number' ? detail.distanceKm
    : typeof args.proposedDistanceKm === 'number' ? args.proposedDistanceKm : null
  if (km === null) return { kind: 'unknown', limitKm: limit }
  if (limit !== null && km > limit) return { kind: 'out_of_range', km, limitKm: limit }
  return { kind: 'in_range', km, limitKm: limit ?? 80 }
}

export type SlaState = 'fresh' | 'waiting' | 'overdue'
/** How long a decision has been held for a person: 15 minutes is "waiting", 30 is "overdue". */
export function decisionSla(createdAt: string, now: number): { minutes: number; state: SlaState } {
  const minutes = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 60_000))
  return { minutes, state: minutes >= 30 ? 'overdue' : minutes >= 15 ? 'waiting' : 'fresh' }
}

/** Actions whose effect cannot be withdrawn, only superseded (reassigned or resolved). */
export const IRREVERSIBLE_ACTIONS = new Set(['raksha.reassign_unit', 'raksha.dispatch_unit', 'sandesh.public_alert'])

/** The glyph state for an agent: held when proposals wait for a person, degraded when not live or failing. */
export function agentGlyphState(summary: Pick<AgentSummary, 'enabled' | 'heartbeat' | 'dead' | 'failedActions'>, heldCount: number): 'healthy' | 'degraded' | 'held' {
  if (!summary.enabled || summary.heartbeat !== 'live' || summary.dead > 0 || summary.failedActions > 0) return 'degraded'
  if (heldCount > 0) return 'held'
  return 'healthy'
}

/** A unit's reported position (current, else base); null when none is recorded. */
export function unitPosition(unit: Pick<UnitRow, 'current_location' | 'base_location'>): [number, number] | null {
  const loc = unit.current_location ?? unit.base_location
  return typeof loc?.latitude === 'number' && typeof loc?.longitude === 'number' ? [loc.latitude, loc.longitude] : null
}

/** Great-circle distance in km (same formula as public.agent_haversine_km). */
export function distanceKm(a: [number, number], b: [number, number]): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b[0] - a[0])
  const dLon = rad(b[1] - a[1])
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(h))
}

// ---------------------------------------------------------------------------
// Field reports from the companion app
// ---------------------------------------------------------------------------

export const FIELD_STATUS_LABEL: Record<FieldReportRow['status'], string> = {
  en_route: 'En route', on_scene: 'On scene', rescued: 'Rescued', blocked: 'Blocked', supplies: 'Supplies updated',
}

/** Field reports for one dispatch order, newest first. */
export function fieldReportsFor(field: FieldActivity | null, orderId: string | null | undefined): FieldReportRow[] {
  if (!field || !orderId) return []
  return field.reports.filter((f) => f.order_id === orderId)
}

/** The latest status report (not a supplies-only update) for an order, if any. */
export function latestFieldStatus(field: FieldActivity | null, orderId: string | null | undefined): FieldReportRow | null {
  return fieldReportsFor(field, orderId).find((f) => f.status !== 'supplies') ?? null
}

/** True when the team's latest status for this order is Blocked. */
/** Whether any report in the incident came from an anonymous session: the reporter's identity is unverified. */
export function hasUnverifiedReporter(unverified: string[] | null, members: Array<{ report: { id: string } | null }>): boolean {
  if (!unverified?.length) return false
  const ids = new Set(unverified)
  return members.some((m) => !!m.report && ids.has(m.report.id))
}

export function isTeamBlocked(field: FieldActivity | null, orderId: string | null | undefined): boolean {
  return latestFieldStatus(field, orderId)?.status === 'blocked'
}

export function suppliesFor(field: FieldActivity | null, unitId: string | null | undefined): UnitSupplies | null {
  if (!field || !unitId) return null
  return field.supplies.find((s) => s.unitId === unitId) ?? null
}

// ---------------------------------------------------------------------------
// Workflow: where an incident stands, from the records only
// ---------------------------------------------------------------------------

export type StageState = 'done' | 'waiting' | 'attention' | 'not_yet'
export interface WorkflowStage { key: string; agent: string | null; label: string; state: StageState; detail: string }

/** True when a pending match review for this incident records contradicting details. */
/** Reports waiting for a person to say whether they duplicate an open incident (one per report). */
/**
 * A head count stated by an incident's reports. Linked reports describe the same incident, so their
 * counts are not added together: the largest stated figure is shown, and disagreements between
 * reports are listed by NIRIKSHA's comparison. Null when no report states the figure.
 */
export function reportedFigure(incident: IncidentView, key: 'peopleAffected' | 'peopleTrapped' | 'vulnerablePeople'): number | null {
  const values = incident.members.map((m) => m.report?.reportedImpacts?.[key]).filter((v): v is number => typeof v === 'number')
  return values.length ? Math.max(...values) : null
}

// ---------------------------------------------------------------------------
// Earned autonomy: how often people agreed with each kind of agent proposal.
// Advice only. A person changes a policy; nothing here changes one.
// ---------------------------------------------------------------------------

/** A reporter's answer to NIRIKSHA's question about a contradiction (no names or contact details). */
export interface CandidateClarification { reportId: string; question: string; answer: 'yes' | 'no' | 'unsure' | null; askedAt: string; answeredAt: string | null }

export interface DecidedAction { action_type: string; status: string; simulation_run_id: string | null; target_id: string; decided_at: string }
export type AutonomyAdvice = 'by_design' | 'earned' | 'lost' | 'keep' | 'too_few'
export interface AutonomyRecord {
  actionType: string
  agent: string
  mode: string
  consequential: boolean
  approved: number
  refusedAtFinalCheck: number
  rejected: number
  decisions: number
  agreement: number | null
  advice: AutonomyAdvice
  suggestedMode: string | null
  explanation: string
}

/** One step more or less independence: escalation < supervised < automatic. */
const AUTONOMY_LADDER = ['escalation', 'supervised', 'automatic']
export const AUTONOMY_RULES = { minToEarn: 20, earnAt: 0.95, minToLose: 10, loseBelow: 0.8 } as const

/**
 * The track record of every action type, from decisions people made on agent proposals. Staging
 * test fixtures do not count; live work and simulation drills do. Approved means the person agreed,
 * even if the final safety check then refused it (counted separately). Cancelled proposals, closed
 * without a decision on their merits, do not count. Consequential actions (a team, a public alert,
 * confirming a report) are never suggested for more independence: they stay with people by design.
 */
export function earnedAutonomy(decided: DecidedAction[], reports: ReportRow[], policies: PolicyRow[]): AutonomyRecord[] {
  const summary = new Map(reports.map((r) => [r.id, r.summary]))
  const counted = decided.filter((a) => datasetOf(a.simulation_run_id, a.target_id, summary.get(a.target_id) ?? null) !== 'test_fixture')
  return policies.map((p) => {
    const mine = counted.filter((a) => a.action_type === p.action_type)
    const approved = mine.filter((a) => a.status === 'executed' || a.status === 'failed').length
    const refusedAtFinalCheck = mine.filter((a) => a.status === 'failed').length
    const rejected = mine.filter((a) => a.status === 'rejected').length
    const decisions = approved + rejected
    const agreement = decisions ? approved / decisions : null
    const step = AUTONOMY_LADDER.indexOf(p.mode_real)
    const pct = agreement === null ? '' : `${Math.round(agreement * 100)}%`
    const record = { actionType: p.action_type, agent: p.agent, mode: p.mode_real, consequential: p.consequential, approved, refusedAtFinalCheck, rejected, decisions, agreement }
    if (p.consequential) {
      return { ...record, advice: 'by_design' as const, suggestedMode: null,
        explanation: decisions ? `People agreed with ${approved} of ${decisions} proposals (${pct}). It stays with a person by design, whatever the record.` : 'It stays with a person by design.' }
    }
    if (agreement !== null && decisions >= AUTONOMY_RULES.minToLose && agreement < AUTONOMY_RULES.loseBelow && step > 0) {
      return { ...record, advice: 'lost' as const, suggestedMode: AUTONOMY_LADDER[step - 1],
        explanation: `People rejected ${rejected} of ${decisions} proposals (agreement ${pct}). Consider a stricter mode until the agent's proposals improve.` }
    }
    if (decisions < AUTONOMY_RULES.minToEarn) {
      return { ...record, advice: 'too_few' as const, suggestedMode: null,
        explanation: `${decisions} of the ${AUTONOMY_RULES.minToEarn} decisions needed before any change is suggested.` }
    }
    if (agreement !== null && agreement >= AUTONOMY_RULES.earnAt && step >= 0 && step < AUTONOMY_LADDER.length - 1) {
      return { ...record, advice: 'earned' as const, suggestedMode: AUTONOMY_LADDER[step + 1],
        explanation: `People agreed with ${approved} of ${decisions} proposals (${pct}). A person may consider letting it run ${AUTONOMY_LADDER[step + 1]}.` }
    }
    return { ...record, advice: 'keep' as const, suggestedMode: null, explanation: `People agreed with ${approved} of ${decisions} proposals (${pct}). No change suggested.` }
  })
}

export function reportsToMatch(incidents: IncidentView[], scope: Scope): string[] {
  return [...new Set(incidents.filter((i) => i.open && inScope(i.simulated, scope)).flatMap((i) => i.candidates).filter((c) => c.decision === 'pending').map((c) => c.report_id))]
}

export function hasContradictingReview(candidates: CandidateRow[]): boolean {
  return candidates.some((c) => c.decision === 'pending' && Array.isArray(c.reasons)
    && (c.reasons as unknown[]).some((r) => typeof r === 'string' && r.startsWith('conflicting details')))
}

/**
 * The citizen -> NIRIKSHA -> TATPAR -> RAKSHA -> person -> responder -> SANDESH -> citizen path
 * for one incident. Every state is read from stored records (reports, decisions, orders, field
 * reports, notifications); nothing is assumed. "waiting" means a person must act.
 */
export function workflowStages(incident: IncidentView, history: IncidentHistory | null): WorkflowStage[] {
  const items = history?.items ?? []
  const decisions = (type: string) => items.filter((i) => i.kind === 'decision' && i.title === type)
  const stateOf = (list: HistoryItem[]): StageState =>
    list.some((d) => d.outcome === 'executed') ? 'done'
      : list.some((d) => d.outcome === 'awaiting_approval' || d.outcome === 'escalated') ? 'waiting'
      : list.some((d) => d.outcome === 'failed') ? 'attention' : 'not_yet'
  const primary = incident.primary?.report ?? null
  const recorded = incident.primary?.analysis ?? null
  const reports = incident.members.filter((m) => m.report)
  const picture = history?.picture ?? null
  const pendingContradicting = (picture?.pendingReviews ?? []).some((p) => p.contradicts) || hasContradictingReview(incident.candidates)
  const assess = decisions('tatpar.assess_incident')
  const recommend = decisions('raksha.dispatch_unit')
  const noUnit = decisions('raksha.no_suitable_unit')
  const order = incident.orders[0] ?? null
  const fieldItems = items.filter((i) => i.kind === 'field' || i.kind === 'claim')
  const notes = items.filter((i) => i.kind === 'notification')
  const read = notes.filter((n) => n.outcome?.endsWith('· read')).length
  const resolved = ['resolved', 'closed'].includes(incident.status)
  const humanRecommendation = recommend.find((d) => d.outcome === 'executed')

  return [
    { key: 'reported', agent: null, label: 'Citizen report', state: reports.length ? 'done' : 'not_yet',
      detail: reports.length ? `${reports.length} report${reports.length === 1 ? '' : 's'}` : 'No report' },
    { key: 'grouped', agent: 'NIRIKSHA', label: 'Grouped into this incident', state: 'done',
      detail: incident.history.map((h) => `${h.report_id} ${h.cause.replace(/_/g, ' ')}`).join(', ') || incident.id },
    { key: 'compared', agent: 'NIRIKSHA', label: 'Reports compared',
      state: !picture ? 'not_yet' : pendingContradicting || picture.conflicts.some((c) => c.severity === 'hard') ? 'attention' : 'done',
      detail: !picture ? 'No comparison yet' : pendingContradicting ? 'A contradicting report waits for review' : picture.conflicts.length ? `${picture.conflicts.length} conflicting detail(s)` : 'No conflicts' },
    // The assessment TATPAR recorded (not a live recalculation, which can differ once a dispatch is resolved).
    { key: 'assessed', agent: 'TATPAR', label: 'Urgency assessed', state: recorded ? 'done' : stateOf(assess),
      detail: recorded ? `${recorded.suggested_priority} · score ${recorded.score} (recorded)` : stateOf(assess) === 'waiting' ? 'Assessment waiting for a person' : 'Not assessed yet' },
    { key: 'verified', agent: null, label: 'Report verified by a person', state: primary?.verificationStatus === 'verified' ? 'done' : 'waiting',
      detail: primary?.verificationStatus ?? 'unknown' },
    { key: 'recommended', agent: 'RAKSHA', label: 'Response recommended',
      state: !order && noUnit.length && !recommend.some((d) => d.outcome === 'awaiting_approval') ? 'attention'
        : recommend.length === 0 ? (order ? 'done' : 'not_yet') : stateOf(recommend) === 'not_yet' ? 'attention' : stateOf(recommend),
      detail: !order && noUnit.length && !recommend.some((d) => d.outcome === 'awaiting_approval') ? 'No suitable unit is free: see RAKSHA'
        : recommend.length === 0 ? (order ? 'Dispatched directly by a person' : 'After verification') : recommend.at(-1)?.approval ?? '' },
    { key: 'dispatched', agent: null, label: 'Dispatch approved by a person', state: order ? 'done' : recommend.some((d) => d.outcome === 'awaiting_approval') ? 'waiting' : 'not_yet',
      detail: order ? `${order.unit_name} · ${humanRecommendation?.approval ?? `by ${order.assigned_by}`}` : 'No dispatch yet' },
    { key: 'responder', agent: null, label: 'Responder on it', state: fieldItems.length ? 'done' : 'not_yet',
      detail: fieldItems.length ? fieldItems[0].title : 'No field update yet' },
    { key: 'notified', agent: 'SANDESH', label: 'Citizen notified in the app', state: notes.length ? 'done' : 'not_yet',
      detail: notes.length ? `${notes.length} notification${notes.length === 1 ? '' : 's'} · ${read} read` : 'None yet' },
    { key: 'resolved', agent: null, label: 'Resolved', state: resolved ? 'done' : 'not_yet', detail: incident.status.replace(/_/g, ' ') },
  ]
}

/** NIRIKSHA Phase 3: how officers decided pairs, by dataset (niriksha_calibration_report). */
export interface CalibrationGroup {
  kind: 'band' | 'pattern'
  group: string
  decisions: number
  confirmedSame: number
  /** Null until the group has the minimum number of decisions. */
  rate: number | null
  note: string | null
}
export interface WrongAutoJoin {
  reportId: string
  incidentId: string
  otherReportId: string
  decidedAt: string
  by: string | null
  score: number | null
  distanceKm: number | null
  snapshot: 'at_decision' | 'backfill_recomputed'
}
export interface CalibrationDataset {
  decisions: number
  same: number
  different: number
  minimumForRate: number
  groups: CalibrationGroup[]
  wrongAutoJoins: WrongAutoJoin[]
}
export interface CalibrationReport {
  live: CalibrationDataset
  test_fixture: CalibrationDataset
  simulation: CalibrationDataset
  thresholds: Record<string, number>
  note: string
}
export interface ThresholdEvaluation { decisions: number; sameJoined: number; sameNotJoined: number; wrongJoins: number }
export interface ThresholdProposal {
  status: 'not_enough_decisions' | 'no_better_option' | 'proposal'
  liveDecisions: number
  needed?: number
  message: string
  now?: ThresholdEvaluation
  proposal?: (ThresholdEvaluation & { guard: string; from: number; to: number }) | null
}

// View model of the Command Centre workspace. Everything here is read from stored records:
// a stage that did not happen is "not yet", a proposal is never shown as done, a figure that
// nobody reported is null (never zero), and distances are straight-line because nothing
// records road travel.
import {
  actionReportIds, actionStatus, distanceKm, hasContradictingReview, hasUnverifiedReporter, isActiveOrder, isPendingDecision, isTeamBlocked,
  unitPosition, type ActionRow, type DatasetMode, type FieldActivity, type IncidentView, type LooseReport, type Priority, type UnitRow,
} from '../model.ts'

export type Coverage =
  | { kind: 'decision'; minutes: number; action: string }
  | { kind: 'covered'; unit: string; stage: string }
  | { kind: 'blocked'; unit: string }
  | { kind: 'uncovered' }
  | { kind: 'closed' }

export interface RegisterRow {
  id: string
  priority: Priority | null
  title: string
  place: string
  category: string | null
  reports: number
  /** Reports waiting for a person to confirm or reject a match. */
  pendingMatches: number
  contradicting: boolean
  verified: boolean
  unverifiedIdentity: boolean
  /** Sums of what reporters said; null when no report states the figure. */
  trapped: number | null
  affected: number | null
  updatedAt: string
  coverage: Coverage
  simulated: boolean
  located: boolean
}

const STAGE_WORD: Record<string, string> = {
  pending_dispatch: 'awaiting dispatch', dispatched: 'dispatched', en_route: 'en route', on_scene: 'on scene', operation_underway: 'operating',
}
export const orderStage = (status: string) => STAGE_WORD[status] ?? status.replace(/_/g, ' ')

function reportedSum(incident: IncidentView, key: 'peopleTrapped' | 'peopleAffected'): number | null {
  const values = incident.members.map((m) => m.report?.reportedImpacts?.[key]).filter((v): v is number => typeof v === 'number')
  return values.length ? values.reduce((a, b) => a + b, 0) : null
}

export function registerRow(incident: IncidentView, field: FieldActivity | null, unverified: string[] | null, now: number): RegisterRow {
  const report = incident.primary?.report ?? null
  const oldest = incident.pendingDecisions.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  const order = incident.activeOrder
  const coverage: Coverage = !incident.open ? { kind: 'closed' }
    : oldest ? { kind: 'decision', minutes: Math.max(0, Math.floor((now - Date.parse(oldest.created_at)) / 60_000)), action: oldest.action_type }
    : order && isTeamBlocked(field, order.id) ? { kind: 'blocked', unit: order.unit_name }
    : order ? { kind: 'covered', unit: order.unit_name, stage: orderStage(order.status) }
    : { kind: 'uncovered' }
  return {
    id: incident.id,
    priority: incident.priority,
    title: report?.summary ?? incident.id,
    place: [incident.location?.locality, incident.location?.taluk].filter(Boolean).join(', ') || 'Location not reported',
    category: report?.category ?? null,
    reports: incident.members.length,
    pendingMatches: incident.candidates.filter((c) => c.decision === 'pending').length,
    contradicting: hasContradictingReview(incident.candidates),
    verified: report?.verificationStatus === 'verified',
    unverifiedIdentity: hasUnverifiedReporter(unverified, incident.members),
    trapped: reportedSum(incident, 'peopleTrapped'),
    affected: reportedSum(incident, 'peopleAffected'),
    updatedAt: incident.lastActivityAt || incident.row.created_at,
    coverage,
    simulated: incident.simulated,
    located: typeof incident.location?.latitude === 'number' && typeof incident.location?.longitude === 'number',
  }
}

/** Decisions first (oldest first), then urgent incidents with no team, then by priority and age. */
export function triageOrder(a: RegisterRow, b: RegisterRow): number {
  const group = (r: RegisterRow) => r.coverage.kind === 'decision' ? 0
    : (r.coverage.kind === 'uncovered' || r.coverage.kind === 'blocked') && (r.priority === 'critical' || r.priority === 'high') ? 1 : 2
  const rank: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }
  return group(a) - group(b)
    || (a.coverage.kind === 'decision' && b.coverage.kind === 'decision' ? b.coverage.minutes - a.coverage.minutes : 0)
    || (rank[b.priority ?? ''] ?? 0) - (rank[a.priority ?? ''] ?? 0)
    || b.updatedAt.localeCompare(a.updatedAt)
}

// --------------------------------------------------------------------------- lifecycle

export type StageKey = 'received' | 'validated' | 'prioritised' | 'proposed' | 'approved' | 'dispatched' | 'resolved'
export type StageMark = 'done' | 'waiting' | 'refused' | 'not_yet'
export interface LifecycleStage {
  key: StageKey
  label: string
  state: StageMark
  at: string | null
  actor: string | null
  detail: string
  /** The record this stage was read from, for the audit view. */
  source: { kind: 'report' | 'action' | 'order' | 'incident'; id: string } | null
}

const latestOf = (actions: ActionRow[], type: string) =>
  actions.filter((a) => a.action_type === type).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null

/**
 * REPORT RECEIVED -> VALIDATED -> PRIORITISED -> RESOURCE PROPOSED -> APPROVED -> DISPATCHED -> RESOLVED.
 * `decider` names the person behind a decision when the incident history is loaded.
 */
export function lifecycle(incident: IncidentView, units: UnitRow[], decider: (a: ActionRow) => string | null = () => null): LifecycleStage[] {
  const reports = incident.members.map((m) => m.report).filter((r): r is NonNullable<typeof r> => !!r)
  const first = reports.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? null
  const primary = incident.primary?.report ?? null
  const unitName = (id: unknown) => units.find((u) => u.id === id)?.name ?? (typeof id === 'string' ? id : 'a unit')
  const person = (a: ActionRow) => decider(a) ?? (a.decided_by ? 'a person' : a.executed_by_kind === 'agent' ? `${a.agent} (within policy)` : null)
  const pending = (a: ActionRow | null) => !!a && isPendingDecision(a)

  const verify = latestOf(incident.actions, 'tatpar.verify_incident')
  const assess = latestOf(incident.actions, 'tatpar.assess_incident')
  const dispatch = latestOf(incident.actions, 'raksha.dispatch_unit')
  const noUnit = latestOf(incident.actions, 'raksha.no_suitable_unit')
  const order = incident.orders.slice().sort((a, b) => b.dispatched_at.localeCompare(a.dispatched_at))[0] ?? null
  const analysis = incident.primary?.analysis ?? null
  const resolved = ['resolved', 'closed'].includes(incident.status)

  // VALIDATED is NIRIKSHA's step: the report was read, checked against open incidents and placed in this one.
  const memberIds = new Set(incident.history.map((h) => h.report_id))
  const consolidations = incident.actions.filter((a) => a.action_type === 'niriksha.consolidate_report' && memberIds.has(a.target_id))
  const grouped = consolidations.filter((a) => a.status === 'executed').sort((a, b) => a.created_at.localeCompare(b.created_at))[0] ?? null
  const groupPending = consolidations.find((a) => isPendingDecision(a)) ?? null
  const primaryLink = incident.primary?.membership ?? null
  const validated: LifecycleStage = grouped
    ? { key: 'validated', label: 'Validated', state: 'done', at: grouped.decided_at ?? grouped.created_at, actor: person(grouped) ?? 'NIRIKSHA',
        detail: `Grouped by NIRIKSHA · ${incident.members.length} report${incident.members.length === 1 ? '' : 's'}`, source: { kind: 'action', id: grouped.id } }
    : primaryLink
    // A membership created by a data backfill records when the backfill ran, not when the report was checked.
    ? { key: 'validated', label: 'Validated', state: 'done', at: /backfill/i.test(`${primaryLink.cause} ${primaryLink.linked_by_label}`) ? null : primaryLink.linked_at, actor: primaryLink.linked_by_label,
        detail: `${primaryLink.cause.replace(/_/g, ' ')} · ${incident.members.length} report${incident.members.length === 1 ? '' : 's'}`, source: primary ? { kind: 'report', id: primary.id } : null }
    : { key: 'validated', label: 'Validated', state: groupPending ? 'waiting' : 'not_yet', at: groupPending?.created_at ?? null, actor: groupPending ? 'NIRIKSHA proposed' : null,
        detail: groupPending ? 'Grouping waits for a person' : 'Not grouped yet', source: groupPending ? { kind: 'action', id: groupPending.id } : null }

  // PRIORITISED is TATPAR's step: severity assessed, and the report confirmed genuine by a person or within policy.
  // The first assessment that took effect: later reassessments must not move this stage after the dispatch.
  const firstAssess = incident.actions.filter((a) => a.action_type === 'tatpar.assess_incident' && a.status === 'executed').sort((a, b) => a.created_at.localeCompare(b.created_at))[0] ?? null
  const genuine = primary?.verificationStatus === 'verified'
  const confirm = genuine ? `confirmed genuine${verify && person(verify) ? ` by ${person(verify)}` : ''}` : pending(verify) ? 'genuine? waits for a person' : 'not yet confirmed genuine'
  const prioritised: LifecycleStage = analysis
    ? { key: 'prioritised', label: 'Prioritised', state: genuine ? 'done' : pending(verify) ? 'waiting' : 'done',
        at: firstAssess ? firstAssess.decided_at ?? firstAssess.created_at : analysis.assessed_at, actor: firstAssess ? person(firstAssess) ?? 'TATPAR' : 'TATPAR',
        detail: `${analysis.suggested_priority} · score ${analysis.score} · ${confirm}`,
        source: pending(verify) ? { kind: 'action', id: verify!.id } : firstAssess ? { kind: 'action', id: firstAssess.id } : assess ? { kind: 'action', id: assess.id } : null }
    : { key: 'prioritised', label: 'Prioritised', state: pending(assess) ? 'waiting' : 'not_yet', at: assess?.created_at ?? null, actor: pending(assess) ? 'TATPAR proposed' : null,
        detail: pending(assess) ? 'Assessment waiting for a person' : 'Not assessed yet', source: assess ? { kind: 'action', id: assess.id } : null }

  const proposed: LifecycleStage = dispatch
    ? { key: 'proposed', label: 'Resource proposed', state: 'done', at: dispatch.created_at, actor: 'RAKSHA',
        detail: unitName((dispatch.args as Record<string, unknown>)?.unitId), source: { kind: 'action', id: dispatch.id } }
    : noUnit && !order
    ? { key: 'proposed', label: 'Resource proposed', state: 'refused', at: noUnit.created_at, actor: 'RAKSHA', detail: 'No suitable unit free', source: { kind: 'action', id: noUnit.id } }
    : { key: 'proposed', label: 'Resource proposed', state: order ? 'done' : 'not_yet', at: null, actor: order ? 'a person (direct dispatch)' : null,
        detail: order ? 'Dispatched directly' : 'After validation', source: null }

  const dispatchStatus = dispatch ? actionStatus(dispatch.status).phase : null
  const approved: LifecycleStage = dispatch && dispatch.status === 'executed'
    ? { key: 'approved', label: 'Approved', state: 'done', at: dispatch.decided_at ?? dispatch.created_at, actor: person(dispatch), detail: dispatch.decision_reason ?? 'Approved', source: { kind: 'action', id: dispatch.id } }
    : dispatch && dispatchStatus === 'needs_decision'
    ? { key: 'approved', label: 'Approved', state: 'waiting', at: dispatch.created_at, actor: null, detail: 'Waiting for a person', source: { kind: 'action', id: dispatch.id } }
    : dispatch && dispatch.status === 'failed' && dispatch.decided_at
    ? { key: 'approved', label: 'Approved', state: 'refused', at: dispatch.decided_at, actor: person(dispatch), detail: 'Approved, then refused at the final check', source: { kind: 'action', id: dispatch.id } }
    : dispatch && dispatch.status === 'rejected'
    ? { key: 'approved', label: 'Approved', state: 'refused', at: dispatch.decided_at, actor: person(dispatch), detail: 'Rejected by a person', source: { kind: 'action', id: dispatch.id } }
    : order
    ? { key: 'approved', label: 'Approved', state: 'done', at: order.dispatched_at, actor: order.assigned_by, detail: 'Dispatched by a person', source: { kind: 'order', id: order.id } }
    : { key: 'approved', label: 'Approved', state: 'not_yet', at: null, actor: null, detail: 'No decision yet', source: null }

  const dispatched: LifecycleStage = order
    ? { key: 'dispatched', label: 'Dispatched', state: 'done', at: order.dispatched_at, actor: order.unit_name,
        detail: isActiveOrder(order) ? orderStage(order.status) : order.status.replace(/_/g, ' '), source: { kind: 'order', id: order.id } }
    : { key: 'dispatched', label: 'Dispatched', state: 'not_yet', at: null, actor: null, detail: 'No unit sent', source: null }

  return [
    { key: 'received', label: 'Report received', state: first ? 'done' : 'not_yet', at: first?.createdAt ?? null, actor: reports.length > 1 ? `${reports.length} reports` : 'Citizen report',
      detail: first ? first.id : 'No report', source: first ? { kind: 'report', id: first.id } : null },
    validated, prioritised, proposed, approved, dispatched,
    { key: 'resolved', label: 'Resolved', state: resolved ? 'done' : 'not_yet', at: resolved ? incident.row.updated_at ?? incident.lastActivityAt : null, actor: null,
      detail: resolved ? incident.status : 'Open', source: resolved ? { kind: 'incident', id: incident.id } : null },
  ]
}

// --------------------------------------------------------------------------- resources

export type UnitState = 'proposed_here' | 'alternative_here' | 'awaiting' | 'assigned' | 'available' | 'unavailable'
export interface ResourceRow {
  unit: UnitRow
  state: UnitState
  /** Incident the unit is assigned to or proposed for. */
  incidentId: string | null
  /** Straight-line km to the selected incident, when both positions are known. */
  km: number | null
  /** Capabilities the selected incident's proposal asked for that this unit has. */
  matches: string[]
}

export function resourceBoard(units: UnitRow[], incidents: IncidentView[], selected: IncidentView | null): ResourceRow[] {
  const pendingFor = new Map<string, string>()
  for (const i of incidents) for (const a of i.pendingDecisions) {
    const unitId = (a.args as Record<string, unknown>)?.unitId
    if (a.action_type === 'raksha.dispatch_unit' && typeof unitId === 'string') pendingFor.set(unitId, i.id)
  }
  const assignedTo = new Map<string, string>()
  for (const i of incidents) if (i.activeOrder) assignedTo.set(i.activeOrder.unit_id, i.id)

  const proposal = selected ? latestOf(selected.actions, 'raksha.dispatch_unit') : null
  const args = (proposal?.args ?? {}) as { unitId?: string; alternatives?: Array<{ id: string }>; requiredCapabilities?: string[] }
  const chosen = proposal && isPendingDecision(proposal) ? args.unitId ?? null : null
  const alternatives = new Set(proposal && isPendingDecision(proposal) ? (args.alternatives ?? []).map((a) => a.id) : [])
  const required = args.requiredCapabilities ?? []
  const to = selected && typeof selected.location?.latitude === 'number' && typeof selected.location?.longitude === 'number'
    ? [selected.location.latitude, selected.location.longitude] as [number, number] : null

  const order: Record<UnitState, number> = { proposed_here: 0, alternative_here: 1, awaiting: 2, assigned: 3, available: 4, unavailable: 5 }
  return units.map((unit): ResourceRow => {
    const from = unitPosition(unit)
    const state: UnitState = unit.id === chosen ? 'proposed_here'
      : alternatives.has(unit.id) ? 'alternative_here'
      : pendingFor.has(unit.id) ? 'awaiting'
      : assignedTo.has(unit.id) || unit.status === 'deployed' ? 'assigned'
      : unit.status === 'available' ? 'available' : 'unavailable'
    return {
      unit, state,
      incidentId: assignedTo.get(unit.id) ?? pendingFor.get(unit.id) ?? unit.assigned_incident_id ?? null,
      km: from && to ? Math.round(distanceKm(from, to) * 10) / 10 : null,
      matches: required.filter((c) => (unit.capabilities ?? []).includes(c)),
    }
  }).sort((a, b) => order[a.state] - order[b.state] || (a.km ?? 1e9) - (b.km ?? 1e9) || a.unit.name.localeCompare(b.unit.name))
}

// --------------------------------------------------------------------------- agent ledger

export type LedgerState = 'waiting' | 'done' | 'refused' | 'rejected' | 'proposed' | 'cancelled'
export function ledgerState(a: ActionRow): LedgerState {
  const phase = actionStatus(a.status).phase
  return phase === 'needs_decision' ? 'waiting' : phase === 'done' ? 'done' : phase === 'failed' ? 'refused'
    : a.status === 'rejected' ? 'rejected' : a.status === 'cancelled' ? 'cancelled' : 'proposed'
}

export interface AgentLedger { agent: string; actions: ActionRow[]; counts: Record<LedgerState, number> }
export function agentLedger(incident: IncidentView, agent: string): AgentLedger {
  const actions = incident.actions.filter((a) => a.agent === agent).sort((a, b) => b.created_at.localeCompare(a.created_at))
  const counts: Record<LedgerState, number> = { waiting: 0, done: 0, refused: 0, rejected: 0, proposed: 0, cancelled: 0 }
  for (const a of actions) counts[ledgerState(a)] += 1
  return { agent, actions, counts }
}

// --------------------------------------------------------------------------- map geometry

/** Degrees and decimal minutes with hemisphere, e.g. 13°20.512′N. */
export function formatCoord(value: number, axis: 'lat' | 'lng'): string {
  const hemi = axis === 'lat' ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W')
  const abs = Math.abs(value)
  const deg = Math.floor(abs)
  const min = (abs - deg) * 60
  return `${deg}°${min.toFixed(3).padStart(6, '0')}′${hemi}`
}

/** A round scale-bar length (1, 2 or 5 × 10^n metres) no longer than maxMetres. */
export function niceScale(maxMetres: number): { metres: number; label: string } {
  if (!(maxMetres > 0)) return { metres: 0, label: '' }
  const pow = 10 ** Math.floor(Math.log10(maxMetres))
  const step = [5, 2, 1].map((f) => f * pow).find((m) => m <= maxMetres) ?? pow
  return { metres: step, label: step >= 1000 ? `${step / 1000} km` : `${step} m` }
}

// --------------------------------------------------------------------------- reports in no incident

export interface UngroupedRow { report: LooseReport; decisions: ActionRow[]; minutes: number | null }

/** Open reports NIRIKSHA has not placed in an incident, with any decision about them waiting for a person. */
export function ungroupedRows(loose: LooseReport[] | null, actions: ActionRow[] | null, mode: DatasetMode, now: number): UngroupedRow[] {
  const wanted = (d: LooseReport['dataset']) => mode === 'qa' || (mode === 'replay' ? d === 'simulation' : d === 'live')
  return (loose ?? []).filter((r) => wanted(r.dataset)).map((report) => {
    const decisions = (actions ?? []).filter((a) => isPendingDecision(a) && actionReportIds(a).includes(report.id)).sort((a, b) => a.created_at.localeCompare(b.created_at))
    return { report, decisions, minutes: decisions.length ? Math.max(0, Math.floor((now - Date.parse(decisions[0].created_at)) / 60_000)) : null }
  }).sort((a, b) => (b.minutes ?? -1) - (a.minutes ?? -1) || b.report.createdAt.localeCompare(a.report.createdAt))
}

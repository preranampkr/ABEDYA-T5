// Coordination Intelligence: resource coverage across every active incident.
//
// Read-only and derived. It uses the operations snapshot already loaded for the screen
// (dataset-isolated by isolateSnapshot) and RAKSHA's own rules from
// packages/raksha-rules (required capabilities, ranking, per-unit reasons, next steps),
// so it never disagrees with RAKSHA and is not a second allocation algorithm.
// It recommends nothing new and changes nothing: dispatch, reassignment and
// reinforcement stay with RAKSHA's proposals and the people who approve them.
//
// Units are only matched to incidents of the same dataset and simulation run (the
// rule of ops_unit_scope_error). Distances are straight-line from each unit's fixed
// recorded location; there is no live GPS.
import {
  explainUnits, nextSteps, rankUnits, requiredCapabilities, type ConsideredUnit,
} from '../../../packages/raksha-rules/index.ts'
import {
  actionStatus, datasetOf, distanceKm, unitPosition,
  type ActionRow, type IncidentView, type Priority, type UnitRow,
} from './model.ts'

export type CoverageState =
  | 'no_suitable_unit' // no available unit in its pool has any required capability
  | 'competing' // its best unit, or a capability it needs, is in demand by other incidents too
  | 'partial' // the best available unit lacks some required capability
  | 'ready' // an available unit fully matches and no other incident needs it
  | 'covered' // an active dispatch order serves it

export interface RakshaNote {
  id: string
  actionType: string
  label: string
  status: string
  statusLabel: string
  pending: boolean
  rationale: string | null
  createdAt: string
}

export interface CoverageRow {
  incidentId: string
  reportId: string | null
  summary: string
  priority: Priority | null
  simulated: boolean
  verified: boolean
  pool: string
  required: string[]
  state: CoverageState
  /** Exact reasons, built from RAKSHA's rules and the snapshot; never invented. */
  reasons: string[]
  allocation: { orderId: string; unitId: string; unitName: string; status: string } | null
  bestUnit: { id: string; name: string; matched: number; missing: string[]; distanceKm: number | null } | null
  considered: ConsideredUnit[]
  nextSteps: string[]
  raksha: RakshaNote | null
  /** RAKSHA reassignment, reinforcement or review waiting for a person. */
  pendingRecommendation: RakshaNote | null
}

export interface CapabilityRow {
  pool: string
  capability: string
  /** Active incidents without a unit that need this capability. */
  demand: number
  /** Available units that have it. */
  available: number
  /** Units with it currently deployed. */
  deployed: number
  shortage: number
  incidents: string[]
}

export interface ConflictRow {
  pool: string
  kind: 'same_unit' | 'capability_shortage'
  /** For same_unit: the unit; for capability_shortage: the capability. */
  subject: string
  unit: { id: string; name: string; status: string; capabilities: string[] } | null
  capability: string | null
  incidents: Array<{ incidentId: string; priority: Priority | null; summary: string }>
  available: number
  demand: number
  statement: string
}

export interface CoordinationPicture {
  active: number
  byPriority: Record<'critical' | 'high' | 'medium' | 'low' | 'unassessed', number>
  units: { total: number; available: number; deployed: number; unavailable: number }
  capabilities: CapabilityRow[]
  coverage: CoverageRow[]
  uncovered: CoverageRow[]
  conflicts: ConflictRow[]
  pools: string[]
}

const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }
const STATE_RANK: Record<CoverageState, number> = { no_suitable_unit: 0, competing: 1, partial: 2, ready: 3, covered: 4 }
const RECOMMENDATIONS = new Set(['raksha.reassign_unit', 'raksha.reinforce', 'raksha.review_response', 'raksha.no_suitable_unit'])
const ACTION_LABEL: Record<string, string> = {
  'raksha.dispatch_unit': 'Dispatch proposal',
  'raksha.no_suitable_unit': 'No suitable unit',
  'raksha.reassign_unit': 'Replacement unit',
  'raksha.reinforce': 'Reinforcement',
  'raksha.review_response': 'Response review',
}

const isDeployed = (u: UnitRow) => u.status === 'deployed' || !!u.assigned_incident_id
const isAvailable = (u: UnitRow) => u.status === 'available' && !u.assigned_incident_id

function poolOf(simulationRunId: string | null | undefined, id: string | null | undefined, label: string | null | undefined): string {
  const dataset = datasetOf(simulationRunId, id, label)
  return dataset === 'simulation' ? `simulation:${simulationRunId}` : dataset
}

function rakshaNote(a: ActionRow): RakshaNote {
  const s = actionStatus(a.status)
  return {
    id: a.id, actionType: a.action_type, label: ACTION_LABEL[a.action_type] ?? a.action_type,
    status: a.status, statusLabel: s.label, pending: s.phase === 'needs_decision',
    rationale: a.rationale ?? null, createdAt: a.created_at,
  }
}

/** The coordination picture for the active incidents and units on screen. */
export function buildCoordination(incidents: IncidentView[], units: UnitRow[], actions: ActionRow[]): CoordinationPicture {
  const active = incidents.filter((i) => i.open)
  const unitPool = new Map(units.map((u) => [u.id, poolOf(u.simulation_run_id, u.id, u.name)]))
  const unitsByPool = new Map<string, UnitRow[]>()
  for (const u of units) unitsByPool.set(unitPool.get(u.id)!, [...(unitsByPool.get(unitPool.get(u.id)!) ?? []), u])
  const rakshaActions = actions.filter((a) => a.agent === 'RAKSHA').sort((a, b) => b.created_at.localeCompare(a.created_at))

  // 1. Each incident against the units of its own pool.
  const rows: CoverageRow[] = active.map((incident) => {
    const report = incident.primary?.report ?? null
    const pool = poolOf(incident.row.simulation_run_id, report?.id ?? incident.id, report?.summary ?? null)
    const required = report ? requiredCapabilities(report.category, report.assistanceNeeds ?? []) : []
    const at = typeof incident.location?.latitude === 'number' && typeof incident.location?.longitude === 'number'
      ? [incident.location.latitude, incident.location.longitude] as [number, number] : null
    const poolUnits = unitsByPool.get(pool) ?? []
    const options = poolUnits.map((u) => {
      const p = unitPosition(u)
      return {
        id: u.id, name: u.name, agency: u.agency, capabilities: u.capabilities ?? [], personnelCount: u.personnel_count ?? 1,
        distanceKm: at && p ? Math.round(distanceKm(at, p) * 100) / 100 : null,
        status: u.status, assignedIncidentId: u.assigned_incident_id,
      }
    })
    const memberIds = new Set([incident.id, ...incident.members.map((m) => m.membership.report_id)])
    const mine = rakshaActions.filter((a) => memberIds.has(a.target_id))
    const latest = mine[0] ? rakshaNote(mine[0]) : null
    const pendingRec = mine.find((a) => RECOMMENDATIONS.has(a.action_type) && actionStatus(a.status).phase === 'needs_decision')
    const order = incident.activeOrder
    const base = {
      incidentId: incident.id, reportId: report?.id ?? null, summary: report?.summary ?? incident.id, priority: incident.priority,
      simulated: incident.simulated, verified: report?.verificationStatus === 'verified', pool, required,
      raksha: latest, pendingRecommendation: pendingRec ? rakshaNote(pendingRec) : null,
    }
    if (order) {
      const unit = units.find((u) => u.id === order.unit_id)
      return {
        ...base, state: 'covered' as const, reasons: [], considered: [], nextSteps: [], bestUnit: null,
        allocation: { orderId: order.id, unitId: order.unit_id, unitName: unit?.name ?? order.unit_name ?? order.unit_id, status: order.status },
      }
    }
    const ranked = rankUnits(options.filter((o) => {
      const u = poolUnits.find((x) => x.id === o.id)!
      return isAvailable(u)
    }), required)
    const best = ranked[0]
    if (!best) {
      const considered = explainUnits(options, required)
      const reasons = [poolUnits.length === 0
        ? 'No response units exist in this dataset'
        : `No available unit in this dataset has ${required.length ? required.join(' or ') : 'a general response capability'}`]
      return { ...base, state: 'no_suitable_unit' as const, reasons, considered, nextSteps: nextSteps(considered, required), bestUnit: null, allocation: null }
    }
    const missing = required.filter((c) => !best.capabilities.includes(c))
    return {
      ...base, state: missing.length ? 'partial' as const : 'ready' as const,
      reasons: missing.length ? [`Best available unit ${best.name} is missing ${missing.join(', ')}`] : [],
      considered: [], nextSteps: [], allocation: null,
      bestUnit: { id: best.id, name: best.name, matched: best.matched, missing, distanceKm: best.distanceKm },
    }
  })

  // 2. Demand against supply, per pool and capability (incidents without a unit only).
  const capabilities: CapabilityRow[] = []
  const pools = [...new Set([...rows.map((r) => r.pool), ...unitsByPool.keys()])].sort()
  for (const pool of pools) {
    const poolUnits = unitsByPool.get(pool) ?? []
    const demandRows = rows.filter((r) => r.pool === pool && r.state !== 'covered')
    const caps = [...new Set([...demandRows.flatMap((r) => r.required), ...poolUnits.flatMap((u) => u.capabilities ?? [])])].sort()
    for (const capability of caps) {
      const needing = demandRows.filter((r) => r.required.includes(capability))
      const available = poolUnits.filter((u) => isAvailable(u) && (u.capabilities ?? []).includes(capability)).length
      const deployed = poolUnits.filter((u) => isDeployed(u) && (u.capabilities ?? []).includes(capability)).length
      capabilities.push({ pool, capability, demand: needing.length, available, deployed, shortage: Math.max(0, needing.length - available), incidents: needing.map((r) => r.incidentId) })
    }
  }

  // 3. Competition: one unit is the best match for several incidents, or a capability is short.
  const conflicts: ConflictRow[] = []
  const brief = (r: CoverageRow) => ({ incidentId: r.incidentId, priority: r.priority, summary: r.summary })
  const byBest = new Map<string, CoverageRow[]>()
  for (const r of rows) if (r.bestUnit) byBest.set(`${r.pool}|${r.bestUnit.id}`, [...(byBest.get(`${r.pool}|${r.bestUnit.id}`) ?? []), r])
  for (const [key, group] of byBest) {
    if (group.length < 2) continue
    const unit = units.find((u) => u.id === key.split('|')[1])!
    const ids = group.map((r) => r.incidentId)
    conflicts.push({
      pool: group[0].pool, kind: 'same_unit', subject: unit.id, capability: null,
      unit: { id: unit.id, name: unit.name, status: unit.status, capabilities: unit.capabilities ?? [] },
      incidents: group.map(brief), available: 1, demand: group.length,
      statement: `${unit.name} is the best available match for ${group.length} incidents (${ids.join(', ')}); it can serve only one.`,
    })
    for (const r of group) r.reasons.push(`${unit.name} is also the best available match for ${ids.filter((x) => x !== r.incidentId).join(', ')}`)
  }
  for (const c of capabilities) {
    if (c.shortage === 0 || c.available === 0) continue // available 0 is shown as "no suitable unit"
    const group = rows.filter((r) => c.incidents.includes(r.incidentId))
    conflicts.push({
      pool: c.pool, kind: 'capability_shortage', subject: c.capability, capability: c.capability, unit: null,
      incidents: group.map(brief), available: c.available, demand: c.demand,
      statement: `${c.demand} incidents without a unit need ${c.capability}; ${c.available} available unit${c.available === 1 ? ' has' : 's have'} it (short by ${c.shortage}).`,
    })
    for (const r of group) r.reasons.push(`${c.demand} incidents need ${c.capability}; only ${c.available} available unit${c.available === 1 ? ' has' : 's have'} it`)
  }
  for (const r of rows) {
    if ((r.state === 'ready' || r.state === 'partial') && conflicts.some((c) => c.incidents.some((i) => i.incidentId === r.incidentId))) r.state = 'competing'
    if (r.pendingRecommendation) r.reasons.push(`RAKSHA ${r.pendingRecommendation.label.toLowerCase()} is waiting for a person (${r.pendingRecommendation.statusLabel.toLowerCase()})`)
    if (r.state !== 'covered' && !r.verified) r.reasons.push('Not verified yet: RAKSHA proposes a unit only after a person verifies the report')
  }

  const order = (a: CoverageRow, b: CoverageRow) =>
    STATE_RANK[a.state] - STATE_RANK[b.state]
    || Number(!!b.pendingRecommendation) - Number(!!a.pendingRecommendation)
    || (PRIORITY_RANK[b.priority ?? ''] ?? 0) - (PRIORITY_RANK[a.priority ?? ''] ?? 0)
    || a.incidentId.localeCompare(b.incidentId)
  rows.sort(order)
  const byPriority = { critical: 0, high: 0, medium: 0, low: 0, unassessed: 0 }
  for (const r of rows) byPriority[(r.priority ?? 'unassessed') as keyof typeof byPriority] += 1

  return {
    active: rows.length,
    byPriority,
    units: {
      total: units.length,
      available: units.filter(isAvailable).length,
      deployed: units.filter(isDeployed).length,
      unavailable: units.filter((u) => !isAvailable(u) && !isDeployed(u)).length,
    },
    capabilities: capabilities.filter((c) => c.demand > 0 || c.available > 0 || c.deployed > 0),
    coverage: rows,
    uncovered: rows.filter((r) => r.state !== 'covered' && r.state !== 'ready' || r.pendingRecommendation !== null),
    conflicts,
    pools,
  }
}

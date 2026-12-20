import type { ProposedAction } from '../../packages/contracts/index.ts'
import { loadIncident, type Agent } from './types.ts'

export interface CandidateUnit {
  id: string
  name: string
  agency: string
  capabilities: string[]
  personnelCount: number
  distanceKm: number | null
}

const CATEGORY_CAPABILITIES: Record<string, string[]> = {
  flooding: ['water_rescue', 'evacuation'],
  waterlogging: ['evacuation', 'water_rescue'],
  blocked_road: ['debris_clearance'],
  damaged_infrastructure: ['debris_clearance', 'evacuation'],
  medical_assistance: ['medical_triage'],
  shelter_required: ['evacuation', 'supply_distribution'],
  food_water: ['supply_distribution'],
  other: [],
}

const NEED_CAPABILITIES: Record<string, string[]> = {
  rescue: ['water_rescue'],
  medical: ['medical_triage'],
  evacuation: ['evacuation'],
  food_water: ['supply_distribution'],
  shelter: ['supply_distribution'],
  transport: ['evacuation'],
}

const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }

export function requiredCapabilities(category: string, needs: string[]): string[] {
  return [...new Set([...(CATEGORY_CAPABILITIES[category] ?? []), ...needs.flatMap((n) => NEED_CAPABILITIES[n] ?? [])])]
}

/**
 * Deterministic ranking: most required capabilities first, then nearest
 * (unknown distance last), then largest team, then id for a stable order.
 */
export function rankUnits(units: CandidateUnit[], required: string[]): Array<CandidateUnit & { matched: number }> {
  return units
    .map((unit) => ({ ...unit, matched: required.filter((cap) => unit.capabilities.includes(cap)).length }))
    .filter((unit) => required.length === 0 || unit.matched > 0)
    .sort(
      (a, b) =>
        b.matched - a.matched ||
        (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY) ||
        b.personnelCount - a.personnelCount ||
        a.id.localeCompare(b.id),
    )
}

interface UnitOption extends CandidateUnit { status: string; assignedIncidentId: string | null }
export interface ConsideredUnit { id: string; name: string; status: string; distanceKm: number | null; matched: number; reasons: string[] }

/** Why each unit in scope cannot serve the incident now (closest and most capable first). */
export function explainUnits(options: UnitOption[], required: string[]): ConsideredUnit[] {
  return options
    .map((u) => {
      const matched = required.filter((c) => u.capabilities.includes(c)).length
      const missing = required.filter((c) => !u.capabilities.includes(c))
      const reasons: string[] = []
      if (u.status === 'deployed' || u.assignedIncidentId) reasons.push(`deployed on ${u.assignedIncidentId ?? 'another incident'}`)
      else if (u.status === 'rest') reasons.push('resting or under maintenance')
      else if (u.status !== 'available') reasons.push(`status ${u.status}`)
      if (required.length && matched === 0) reasons.push(`has none of the required capabilities (${required.join(', ')})`)
      else if (missing.length) reasons.push(`missing ${missing.join(', ')}`)
      return { id: u.id, name: u.name, status: u.status, distanceKm: u.distanceKm, matched, reasons }
    })
    .sort((a, b) => b.matched - a.matched || (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id))
}

/** Concrete next actions for a person, from the units that could help once free. */
export function nextSteps(considered: ConsideredUnit[], required: string[]): string[] {
  const capable = considered.filter((u) => u.matched > 0 || required.length === 0)
  const steps: string[] = []
  for (const u of capable.filter((x) => x.reasons.some((r) => r.startsWith('deployed'))).slice(0, 2)) {
    steps.push(`Free ${u.name}: resolve or cancel its dispatch (${u.reasons.find((r) => r.startsWith('deployed'))})`)
  }
  for (const u of capable.filter((x) => x.status === 'rest').slice(0, 2)) steps.push(`Bring ${u.name} back from rest if it can be made ready`)
  steps.push(`Request a unit with ${required.join(', ') || 'general response'} capability from outside the current pool`)
  steps.push('If anyone is in immediate danger, coordinate by phone with local responders')
  return steps
}

/** Ranked available units (same dataset) that could replace or join the current one, with reasons. */
async function rankedOptions(db: Parameters<Agent['handle']>[1]['db'], reportId: string, excludeUnitId: string | null, required: string[]) {
  const units = (await db.rpc<CandidateUnit[]>('agent_candidate_units', { p_report_id: reportId })) ?? []
  return rankUnits(units.filter((u) => u.id !== excludeUnitId), required).slice(0, 3).map((u) => ({
    id: u.id, name: u.name, agency: u.agency, matched: u.matched, of: required.length,
    missing: required.filter((c) => !u.capabilities.includes(c)), distanceKm: u.distanceKm, personnelCount: u.personnelCount,
  }))
}
const describe = (o: { name: string; matched: number; of: number; distanceKm: number | null; missing: string[] }) =>
  `${o.name} (${o.matched}/${o.of} capabilities${o.missing.length ? `, missing ${o.missing.join(', ')}` : ''}, ${o.distanceKm != null ? `${o.distanceKm} km straight-line` : 'distance unknown'})`

export const raksha: Agent = {
  name: 'RAKSHA',
  async handle(task, { db }) {
    if (task.event.type === 'incident.priority_changed') {
      const { incidentId, primaryReportId, from, to, orderId, orderPriority } = task.event.payload as Record<string, string | null>
      // Only a rise above the active order's priority needs a person to look at the response.
      if (!orderId || !primaryReportId || PRIORITY_RANK[String(to)] <= PRIORITY_RANK[String(orderPriority)]) return []
      const proposals: ProposedAction[] = [
        {
          actionType: 'raksha.review_response',
          targetId: primaryReportId,
          args: { incidentId, orderId, from, to, orderPriority },
          rationale: `${incidentId} is now ${to} priority, above the ${orderPriority} priority of active order ${orderId}. The order is unchanged; a helper should review the response.`,
          idempotencyKey: `raksha.review:${incidentId}:${task.event.id}`,
        },
      ]
      // Reinforcement advice: units that could join. One active order per incident, so a person arranges it.
      const incident = await loadIncident(db, primaryReportId)
      if (incident) {
        const required = requiredCapabilities(incident.report.category, incident.incident?.assistanceNeeds ?? incident.report.assistanceNeeds ?? [])
        const options = await rankedOptions(db, primaryReportId, incident.activeOrder?.unitId ?? null, required)
        if (options.length) {
          proposals.push({
            actionType: 'raksha.reinforce',
            targetId: primaryReportId,
            args: { incidentId, orderId, from, to, requiredCapabilities: required, candidates: options, distanceBasis: 'straight_line' },
            rationale: `${incidentId} rose to ${to}. Units that could reinforce: ${options.map(describe).join('; ')}. ` +
              'ABHEDYA keeps one active order per incident, so a person arranges any reinforcement; nothing is dispatched.',
            idempotencyKey: `raksha.reinforce:${incidentId}:${task.event.id}`,
          })
        }
      }
      return proposals
    }
    if (task.event.type === 'field.reported') {
      const p = task.event.payload as { reportId?: string; orderId?: string; unitId?: string; note?: string | null; blocked?: boolean; actorLabel?: string }
      // Only a blocked team needs RAKSHA: a person decides whether to reroute, reinforce or reassign.
      if (!p.blocked || !p.reportId || !p.orderId) return []
      const incident = await loadIncident(db, p.reportId)
      if (!incident || ['resolved', 'closed'].includes(incident.report.status)) return []
      const proposals: ProposedAction[] = [
        {
          actionType: 'raksha.review_response',
          targetId: p.reportId,
          args: { incidentId: incident.incident?.incidentId ?? p.reportId, orderId: p.orderId, unitId: p.unitId ?? null, reason: 'team_blocked', note: p.note ?? null },
          rationale: `${p.actorLabel ?? 'The field team'} reported the team blocked on order ${p.orderId}: "${p.note ?? ''}". The order is unchanged; a helper should decide whether to reroute, reinforce or reassign.`,
          idempotencyKey: `raksha.review:${p.reportId}:${task.event.id}`,
        },
      ]
      // An executable alternative: the best free unit of the same dataset takes over (only if a person approves).
      const required = requiredCapabilities(incident.report.category, incident.incident?.assistanceNeeds ?? incident.report.assistanceNeeds ?? [])
      const options = await rankedOptions(db, p.reportId, p.unitId ?? null, required)
      const best = options[0]
      if (best) {
        proposals.push({
          actionType: 'raksha.reassign_unit',
          targetId: p.reportId,
          args: {
            expectedOrderId: p.orderId, currentUnitId: p.unitId ?? null, newUnitId: best.id,
            reason: `team blocked: ${(p.note ?? 'no note').slice(0, 200)}`,
            missionBrief: `Take over order ${p.orderId} for ${p.reportId}; the first team reported: ${(p.note ?? 'blocked').slice(0, 200)}`,
            candidates: options, requiredCapabilities: required, distanceBasis: 'straight_line',
          },
          rationale: `The team on order ${p.orderId} is blocked ("${p.note ?? ''}"). Best available replacement: ${describe(best)}` +
            (options.length > 1 ? `; alternatives: ${options.slice(1).map(describe).join('; ')}` : '') +
            '. Approving replaces the unit; rejecting keeps the current team on the order.',
          idempotencyKey: `raksha.reassign:${p.reportId}:${task.event.id}`,
        })
      }
      return proposals
    }
    if (task.event.type !== 'incident.verified') return []
    const reportId = String(task.event.payload.reportId ?? task.event.aggregateId)
    const incident = await loadIncident(db, reportId)
    if (!incident || incident.activeOrder || ['resolved', 'closed'].includes(incident.report.status)) return []
    // One response per incident: linked reports, and incidents that already have an order, are skipped.
    if (incident.incident && (incident.incident.role !== 'primary' || incident.incident.activeOrder)) return []

    const needs = incident.incident?.assistanceNeeds ?? incident.report.assistanceNeeds ?? []
    const required = requiredCapabilities(incident.report.category, needs)
    const units = await db.rpc<CandidateUnit[]>('agent_candidate_units', { p_report_id: reportId })
    const ranked = rankUnits(units ?? [], required)
    const best = ranked[0]
    const priority = incident.incident?.priority ?? incident.priorityOverride ?? incident.assessment?.priority ?? incident.report.urgency
    const place = `${incident.report.locality}, ${incident.report.district}`

    // No unit can serve: say so to a person, with every unit considered and why, instead of a
    // dispatch proposal without a unit.
    if (!best) {
      const considered = explainUnits((await db.rpc<UnitOption[]>('agent_unit_options', { p_report_id: reportId })) ?? [], required)
      const steps = nextSteps(considered, required)
      const counts = considered.reduce<Record<string, number>>((m, u) => {
        const key = u.reasons.some((r) => r.startsWith('deployed')) ? 'deployed elsewhere' : u.status === 'rest' ? 'resting' : u.matched === 0 && required.length ? 'without the capability' : 'other'
        return { ...m, [key]: (m[key] ?? 0) + 1 }
      }, {})
      return [{
        actionType: 'raksha.no_suitable_unit',
        targetId: reportId,
        args: { priority, requiredCapabilities: required, considered: considered.slice(0, 15), nextSteps: steps, distanceBasis: 'straight_line' },
        rationale: `No available unit can serve ${reportId} (${place}, priority ${priority}): it needs ${required.join(', ') || 'a general response'}. ` +
          `${considered.length} unit(s) considered${Object.keys(counts).length ? ` (${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')})` : ''}. ` +
          `Next: ${steps[0]}.`,
        idempotencyKey: `raksha.no_unit:${reportId}:${task.event.id}`,
      }]
    }
    const missing = required.filter((c) => !best.capabilities.includes(c))

    return [
      {
        actionType: 'raksha.dispatch_unit',
        targetId: reportId,
        args: {
          unitId: best.id,
          priority,
          requiredCapabilities: required,
          missionBrief:
            `${incident.report.category.replace(/_/g, ' ')} at ${place}. Priority ${priority}. ` +
            `Required: ${required.join(', ') || 'general response'}. Report ${reportId}.`,
          proposedDistanceKm: best?.distanceKm ?? null,
          distanceBasis: 'straight_line',
          missingCapabilities: missing,
          alternatives: ranked.slice(1, 4).map((u) => ({ id: u.id, name: u.name, distanceKm: u.distanceKm, matched: u.matched })),
        },
        rationale:
          `${best.name} matches ${best.matched}/${required.length || 0} required capabilities` +
          (missing.length ? ` (missing ${missing.join(', ')})` : '') +
          (best.distanceKm != null ? `, ${best.distanceKm} km away in a straight line` : ', distance unknown') +
          `; ${ranked.length} suitable unit(s) available.`,
        // A new key per chosen unit lets a retry pick another unit if this one was taken.
        idempotencyKey: `raksha.dispatch:${reportId}:${best.id}`,
      },
    ]
  },
}

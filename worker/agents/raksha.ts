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

export const raksha: Agent = {
  name: 'RAKSHA',
  async handle(task, { db }) {
    if (task.event.type === 'incident.priority_changed') {
      const { incidentId, primaryReportId, from, to, orderId, orderPriority } = task.event.payload as Record<string, string | null>
      // Only a rise above the active order's priority needs a person to look at the response.
      if (!orderId || !primaryReportId || PRIORITY_RANK[String(to)] <= PRIORITY_RANK[String(orderPriority)]) return []
      return [
        {
          actionType: 'raksha.review_response',
          targetId: primaryReportId,
          args: { incidentId, orderId, from, to, orderPriority },
          rationale: `${incidentId} is now ${to} priority, above the ${orderPriority} priority of active order ${orderId}. The order is unchanged; a helper should review the response.`,
          idempotencyKey: `raksha.review:${incidentId}:${task.event.id}`,
        },
      ]
    }
    if (task.event.type === 'field.reported') {
      const p = task.event.payload as { reportId?: string; orderId?: string; unitId?: string; note?: string | null; blocked?: boolean; actorLabel?: string }
      // Only a blocked team needs RAKSHA: a person decides whether to reroute, reinforce or reassign.
      if (!p.blocked || !p.reportId || !p.orderId) return []
      const incident = await loadIncident(db, p.reportId)
      if (!incident || ['resolved', 'closed'].includes(incident.report.status)) return []
      return [
        {
          actionType: 'raksha.review_response',
          targetId: p.reportId,
          args: { incidentId: incident.incident?.incidentId ?? p.reportId, orderId: p.orderId, unitId: p.unitId ?? null, reason: 'team_blocked', note: p.note ?? null },
          rationale: `${p.actorLabel ?? 'The field team'} reported the team blocked on order ${p.orderId}: "${p.note ?? ''}". The order is unchanged; a helper should decide whether to reroute, reinforce or reassign.`,
          idempotencyKey: `raksha.review:${p.reportId}:${task.event.id}`,
        },
      ]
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

    return [
      {
        actionType: 'raksha.dispatch_unit',
        targetId: reportId,
        args: {
          unitId: best?.id ?? null,
          priority,
          requiredCapabilities: required,
          missionBrief:
            `${incident.report.category.replace(/_/g, ' ')} at ${place}. Priority ${priority}. ` +
            `Required: ${required.join(', ') || 'general response'}. Report ${reportId}.`,
          proposedDistanceKm: best?.distanceKm ?? null,
          alternatives: ranked.slice(1, 4).map((u) => ({ id: u.id, name: u.name, distanceKm: u.distanceKm, matched: u.matched })),
          noUnitReason: best ? undefined : `No available unit with ${required.join(' or ') || 'any capability'} in scope`,
        },
        rationale: best
          ? `${best.name} matches ${best.matched}/${required.length || 0} required capabilities` +
            (best.distanceKm != null ? `, ${best.distanceKm} km away` : ', distance unknown') +
            `; ${ranked.length} suitable unit(s) available.`
          : `No suitable available unit for ${reportId}; escalating for human intervention.`,
        // A new key per chosen unit lets a retry pick another unit if this one was taken.
        idempotencyKey: `raksha.dispatch:${reportId}:${best?.id ?? `none:${task.event.id}:${task.attempt}`}`,
      },
    ]
  },
}

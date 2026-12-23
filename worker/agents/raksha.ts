import type { ProposedAction } from '../../packages/contracts/index.ts'
import { describeEnvironment } from '../../packages/environment/index.ts'
import { describeAccess, loadEnvironment, loadIncident, loadQuietArea, type Agent } from './types.ts'

import {
  explainUnits, nextSteps, rankUnits, requiredCapabilities,
  type CandidateUnit, type ConsideredUnit, type UnitOption,
} from '../../packages/raksha-rules/index.ts'

export { explainUnits, nextSteps, rankUnits, requiredCapabilities }
export type { CandidateUnit, ConsideredUnit, UnitOption }

const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }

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
    if (task.event.type === 'area.assessed') {
      // A team suited to checking a quiet area: advice for a person. Nothing is dispatched.
      const area = await loadQuietArea(db, task.event.payload.quietAreaId)
      if (!area || area.status === 'closed') return []
      const incident = await loadIncident(db, area.latestReportId)
      const required = requiredCapabilities(incident?.report.category ?? 'flooding', incident?.incident?.assistanceNeeds ?? incident?.report.assistanceNeeds ?? [])
      const options = await rankedOptions(db, area.latestReportId, null, required)
      const blocked = describeAccess(area.evidence.access)
      return [{
        actionType: 'raksha.suggest_area_check',
        targetId: area.latestReportId,
        args: { quietAreaId: area.id, requiredCapabilities: required, options, suggestedUnitId: options[0]?.id ?? null, distanceBasis: 'straight_line' },
        rationale: (options.length
          ? `To check ${area.locality} (${area.significance ?? 'unrated'} information gap): best suited ${describe(options[0])}` +
            (options.length > 1 ? `; also ${options.slice(1).map(describe).join('; ')}` : '') + '.'
          : `No available team suited to checking ${area.locality} (needs ${required.join(', ') || 'a general response'}).`) +
          (blocked.length ? ` Access: ${blocked.join('; ')}; plan another way in.` : '') +
          ' Review only: nothing is dispatched; a person decides whether to send a team.',
        idempotencyKey: `raksha.area_check:${area.id}`,
      }]
    }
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
        const key = u.reasons.some((r) => r.startsWith('deployed')) ? 'deployed elsewhere' : u.reasons.some((r) => r.startsWith('proposed for')) ? 'already proposed elsewhere' : u.status === 'rest' ? 'resting' : u.matched === 0 && required.length ? 'without the capability' : 'other'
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
    const replanAfter = typeof task.event.payload.replanAfter === 'string' ? task.event.payload.replanAfter : null
    // Environmental context for the person approving: unit choice and approval rules are unchanged.
    const env = describeEnvironment(await loadEnvironment(db, incident.report))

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
          environment: env,
        },
        rationale:
          `${best.name} matches ${best.matched}/${required.length || 0} required capabilities` +
          (missing.length ? ` (missing ${missing.join(', ')})` : '') +
          (best.distanceKm != null ? `, ${best.distanceKm} km away in a straight line` : ', distance unknown') +
          `; ${ranked.length} suitable unit(s) available.` +
          (best.contestedBy ? ` Also proposed for ${best.contestedBy}, which is less urgent; only one can have it.` : '') +
          (replanAfter ? ' New proposal: the team approved earlier was assigned elsewhere before it could be sent.' : '') +
          (env.lines.length ? ` Environment (context for the approver; the unit choice does not use it): ${env.lines.join(' ')}` : ''),
        // A new key per chosen unit lets a retry pick another unit if this one was taken; a re-plan
        // after a refused approval has its own key, so it can offer the same unit once it is free.
        idempotencyKey: `raksha.dispatch:${reportId}:${best.id}${replanAfter ? `:replan:${replanAfter}` : ''}`,
      },
    ]
  },
}

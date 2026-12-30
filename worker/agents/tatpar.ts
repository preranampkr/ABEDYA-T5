import type { ProposedAction } from '../../packages/contracts/index.ts'
import { describeEnvironment } from '../../packages/environment/index.ts'
import { loadEnvironment, loadIncident, loadQuietArea, type Agent, type QuietEvidence } from './types.ts'

/**
 * TATPAR: when NIRIKSHA has placed a report in an incident, has the
 * authoritative MEDHA priority computed for it (every report keeps its own
 * assessment). Verification is proposed only for an incident's primary report;
 * the execution policy decides whether that runs automatically.
 *
 * A field report (field.reported) that carries information about conditions
 * (blocked, on scene, or a note) asks for the assessment to be run again, with the
 * field report named in the rationale. Supplies-only and "en route" reports carry
 * no such information and are ignored.
 *
 * An observed high or severe environmental risk (risk.assessed, medha-rules-v6) asks for the open
 * reports within 5 km to be assessed again, but only those whose priority would change, at most
 * MAX_RISK_REASSESSMENTS per reading, nearest first. It never dispatches anything.
 */
interface PriorityPreview {
  stored: { priority: string; score: number; confidence: number; algorithmVersion: string } | null
  preview: { priority: string; score: number; confidence: number }
  changed: boolean
  addedFactors: Array<{ key: string; label: string; points: number }>
  removedFactors: string[]
}

export const tatpar: Agent = {
  name: 'TATPAR',
  async handle(task, { db }) {
    if (task.event.type === 'area.quiet') {
      const area = await loadQuietArea(db, task.event.payload.quietAreaId)
      if (!area || area.status === 'closed') return []
      const { significance, reasons } = quietSignificance(area.evidence)
      return [{
        actionType: 'tatpar.assess_quiet_area',
        targetId: area.latestReportId,
        args: { quietAreaId: area.id, significance, reasons },
        rationale: `Information gap in ${area.locality}: ${significance} significance. ${reasons.join('; ')}. ` +
          'Not a confirmed emergency: it says how much it matters to find out, not that people are in danger.',
        idempotencyKey: `tatpar.quiet:${area.id}`,
      }]
    }
    if (task.event.type === 'risk.assessed') return reassessNearRisk(db, String(task.event.payload.riskId ?? task.event.aggregateId), task.event.id)
    const reportId = String(
      task.event.type === 'incident.primary_changed' ? task.event.payload.newReportId : task.event.payload.reportId ?? task.event.aggregateId,
    )
    const incident = await loadIncident(db, reportId)
    if (!incident || ['resolved', 'closed'].includes(incident.report.status)) return []

    if (task.event.type === 'field.reported') {
      const p = task.event.payload as { status?: string; note?: string | null; actorLabel?: string; fieldReportId?: number | string }
      const note = typeof p.note === 'string' ? p.note.trim() : ''
      if (!(p.status === 'blocked' || p.status === 'on_scene' || note)) return []
      // Propose a reassessment only when the field evidence would change the stored one.
      const preview = await db.rpc<PriorityPreview>('agent_priority_preview', { p_report_id: reportId })
      if (!preview?.changed) return []
      const said = note ? `: "${note}"` : ''
      const before = preview.stored ? `${preview.stored.priority} (score ${preview.stored.score}, confidence ${Math.round(preview.stored.confidence * 100)}%)` : 'not yet assessed'
      const after = `${preview.preview.priority} (score ${preview.preview.score}, confidence ${Math.round(preview.preview.confidence * 100)}%)`
      const evidence = [
        ...preview.addedFactors.map((f) => `+ ${f.label}${f.points ? ` (${f.points > 0 ? '+' : ''}${f.points})` : ''}`),
        ...preview.removedFactors.map((k) => `- ${k.replace(/-/g, ' ')} no longer applies`),
      ].join('; ')
      return [
        {
          actionType: 'tatpar.assess_incident',
          targetId: reportId,
          args: { reportId, fieldReportId: p.fieldReportId ?? null, fieldStatus: p.status ?? null, before: preview.stored, after: preview.preview },
          rationale: `Field report from ${p.actorLabel ?? 'a responder'} (${String(p.status ?? 'note').replace(/_/g, ' ')})${said}. ` +
            `Assessment would change from ${before} to ${after}${evidence ? `. Evidence: ${evidence}` : ''}.`,
          idempotencyKey: `tatpar.assess:${reportId}:${task.event.id}`,
        },
      ]
    }

    // incident.reported is routed to NIRIKSHA from Phase 2 on. A TATPAR task queued for it before
    // the migration is handled like incident.consolidated, so its report is still assessed.
    if (task.event.type === 'incident.consolidated' || task.event.type === 'incident.reported') {
      // Environmental context is explained to the reviewer, kind by kind; it does not change the score.
      const env = describeEnvironment(await loadEnvironment(db, incident.report))
      const consolidated: ProposedAction[] = [
        {
          actionType: 'tatpar.assess_incident',
          targetId: reportId,
          args: { reportId, environment: env },
          rationale: `New ${incident.report.category} report in ${incident.report.locality}, ${incident.report.district}; computing authoritative priority.` +
            (env.lines.length ? ` Environment: ${env.lines.join(' ')} ${env.note}` : ''),
          idempotencyKey: `tatpar.assess:${reportId}:${task.event.id}`,
        },
      ]
      // A report that was already assessed (for example, unlinked into its own incident) produces
      // no new incident.assessed event when its assessment is unchanged, so verify it now.
      if (incident.incident?.role === 'primary' && incident.report.verificationStatus === 'unverified' && incident.assessment) {
        consolidated.push(verification(reportId, incident.assessment))
      }
      // A report joining an incident can change the primary's assessment (people at risk from
      // linked reports, new contradictions). Propose a reassessment only if it would change.
      const primaryId = incident.incident?.primaryReportId
      if (task.event.type === 'incident.consolidated' && incident.incident?.role === 'linked' && primaryId && primaryId !== reportId) {
        const preview = await db.rpc<PriorityPreview>('agent_priority_preview', { p_report_id: primaryId })
        if (preview?.changed && preview.stored) {
          const evidence = preview.addedFactors.map((f) => `+ ${f.label}${f.points ? ` (+${f.points})` : ''}`).join('; ')
          consolidated.push({
            actionType: 'tatpar.assess_incident',
            targetId: primaryId,
            args: { reportId: primaryId, linkedReportId: reportId, before: preview.stored, after: preview.preview },
            rationale: `${reportId} was linked to ${incident.incident.incidentId}. The primary ${primaryId}'s assessment would change from ` +
              `${preview.stored.priority} (score ${preview.stored.score}, confidence ${Math.round(preview.stored.confidence * 100)}%) to ` +
              `${preview.preview.priority} (score ${preview.preview.score}, confidence ${Math.round(preview.preview.confidence * 100)}%)` +
              `${evidence ? `. Evidence: ${evidence}` : ''}.`,
            idempotencyKey: `tatpar.assess:${primaryId}:linked:${task.event.id}`,
          })
        }
      }
      return consolidated
    }

    const proposals: ProposedAction[] = []
    const summary = incident.incident
    // A manual incident priority is never lifted automatically: if this report is now assessed
    // above it, a helper is asked to review.
    if (task.event.type === 'incident.assessed' && summary?.overrideSupersededBy === reportId) {
      proposals.push({
        actionType: 'tatpar.review_incident_priority',
        targetId: summary.primaryReportId ?? reportId,
        args: { incidentId: summary.incidentId, overrideSupersededBy: reportId, priority: summary.priority },
        rationale: `${summary.incidentId} has a manual priority of ${summary.priority}, but report ${reportId} is assessed higher. The override is kept until a helper reviews it.`,
        idempotencyKey: `tatpar.review_priority:${summary.incidentId}:${reportId}:${task.event.id}`,
      })
    }

    // Verification is for the incident's primary report only; linked reports never trigger RAKSHA.
    if (summary && summary.role !== 'primary') return proposals
    const verifyNow =
      (task.event.type === 'incident.assessed' || task.event.type === 'incident.primary_changed') &&
      incident.report.verificationStatus === 'unverified' && incident.assessment
    if (verifyNow && incident.assessment) {
      proposals.push(verification(reportId, incident.assessment))
    }
    return proposals
  },
}

function verification(reportId: string, assessment: { priority: string; score: number; confidence: number }): ProposedAction {
  const { priority, score, confidence } = assessment
  return {
    actionType: 'tatpar.verify_incident',
    targetId: reportId,
    args: {
      reportId,
      note: `TATPAR verification: ${priority} priority, score ${score}, confidence ${Number(confidence).toFixed(2)}.`,
    },
    rationale: `Assessed ${priority} (score ${score}, confidence ${Number(confidence).toFixed(2)}). Verification lets RAKSHA allocate resources.`,
    idempotencyKey: `tatpar.verify:${reportId}`,
  }
}

const RISK_POINTS: Record<string, number> = { severe: 2, high: 2, moderate: 1, low: 0 }

/**
 * How much an information gap matters (rules, no model): people last known to be trapped, risk
 * nearby, access reported blocked, and how long the area has been silent. high at 5 points or more,
 * moderate at 3, otherwise low.
 */
export function quietSignificance(ev: QuietEvidence): { significance: 'high' | 'moderate' | 'low'; points: number; reasons: string[] } {
  const reasons: string[] = []
  let points = 0
  const trapped = ev.lastKnownTrapped ?? 0
  if (trapped >= 5) { points += 3; reasons.push(`${trapped} people last known trapped (+3)`) }
  else if (trapped > 0) { points += 2; reasons.push(`${trapped} people last known trapped (+2)`) }
  if (ev.risk) {
    const p = RISK_POINTS[ev.risk.level] ?? 0
    points += p
    reasons.push(`${ev.risk.level} environmental risk nearby (+${p})`)
  }
  if (ev.access.length) { points += 2; reasons.push(`access reported blocked ${ev.access.length} time(s) (+2)`) }
  if (ev.quietMinutes >= 120) { points += 1; reasons.push(`silent for ${ev.quietMinutes} min (+1)`) }
  if (reasons.length === 0) reasons.push('no aggravating factor')
  return { significance: points >= 5 ? 'high' : points >= 3 ? 'moderate' : 'low', points, reasons }
}

export const MAX_RISK_REASSESSMENTS = 20

interface ReportsNearRisk {
  riskId: string
  level: string
  kind: string | null
  place: string
  source: string
  counts: boolean
  reports: Array<{ reportId: string; km: number }>
}

async function reassessNearRisk(db: Parameters<Agent['handle']>[1]['db'], riskId: string, eventId: number | string): Promise<ProposedAction[]> {
  const near = await db.rpc<ReportsNearRisk | null>('agent_reports_near_risk', { p_risk_id: riskId })
  if (!near?.counts) return []
  const proposals: ProposedAction[] = []
  for (const { reportId, km } of near.reports) {
    if (proposals.length >= MAX_RISK_REASSESSMENTS) break
    const preview = await db.rpc<PriorityPreview>('agent_priority_preview', { p_report_id: reportId })
    // Only an assessed report whose priority would change; a score-only change is left for the next reassessment.
    if (!preview?.stored || preview.preview.priority === preview.stored.priority) continue
    const evidence = preview.addedFactors.map((f) => `+ ${f.label}${f.points ? ` (${f.points > 0 ? '+' : ''}${f.points})` : ''}`).join('; ')
    proposals.push({
      actionType: 'tatpar.assess_incident',
      targetId: reportId,
      args: { reportId, riskId, riskLevel: near.level, distanceKm: km, before: preview.stored, after: preview.preview },
      rationale: `NIRIKSHA scored ${near.place} (${near.source}) ${near.level}, observed, ${km} km from ${reportId}. ` +
        `Its assessment would change from ${preview.stored.priority} (score ${preview.stored.score}) to ${preview.preview.priority} ` +
        `(score ${preview.preview.score})${evidence ? `. Evidence: ${evidence}` : ''}. This changes priority only; dispatch still needs a person.`,
      idempotencyKey: `tatpar.assess:${reportId}:risk:${eventId}`,
    })
  }
  return proposals
}

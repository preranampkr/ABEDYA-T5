import { loadIncident, type Agent } from './types.ts'

/**
 * TATPAR: on a new incident, has the authoritative MEDHA priority computed
 * (medha_calculate_priority, in SQL). Once assessed, proposes verification;
 * the execution policy decides whether that runs automatically.
 */
export const tatpar: Agent = {
  name: 'TATPAR',
  async handle(task, { db }) {
    const reportId = String(task.event.payload.reportId ?? task.event.aggregateId)
    const incident = await loadIncident(db, reportId)
    if (!incident || ['resolved', 'closed'].includes(incident.report.status)) return []

    if (task.event.type === 'incident.reported') {
      return [
        {
          actionType: 'tatpar.assess_incident',
          targetId: reportId,
          args: { reportId },
          rationale: `New ${incident.report.category} report in ${incident.report.locality}, ${incident.report.district}; computing authoritative priority.`,
          idempotencyKey: `tatpar.assess:${reportId}:${task.event.id}`,
        },
      ]
    }

    if (task.event.type === 'incident.assessed' && incident.report.verificationStatus === 'unverified' && incident.assessment) {
      const { priority, score, confidence } = incident.assessment
      return [
        {
          actionType: 'tatpar.verify_incident',
          targetId: reportId,
          args: {
            reportId,
            note: `TATPAR verification: ${priority} priority, score ${score}, confidence ${Number(confidence).toFixed(2)}.`,
          },
          rationale: `Assessed ${priority} (score ${score}, confidence ${Number(confidence).toFixed(2)}). Verification lets RAKSHA allocate resources.`,
          idempotencyKey: `tatpar.verify:${reportId}`,
        },
      ]
    }
    return []
  },
}

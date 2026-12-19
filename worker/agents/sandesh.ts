import type { ProposedAction } from '../../packages/contracts/index.ts'
import { loadIncident, simulationPrefix, type Agent } from './types.ts'

interface RiskContext {
  id: string
  district: string
  level: string
  score: number
  reasons: string[]
  simulationRunId: string | null
  alreadyAlerted: boolean
}

const STAGE_TEXT: Record<string, string> = {
  en_route: 'is on the way to your location',
  on_scene: 'has reached your location',
}

/**
 * SANDESH: builds messages only from facts in the database (the triggering
 * event and the incident/order/risk it refers to). The template is the
 * source of truth; an optional LLM may rephrase it under strict validation.
 */
export const sandesh: Agent = {
  name: 'SANDESH',
  async handle(task, { db, composer }) {
    const event = task.event
    const factRefs = [String(event.id)]

    if (event.type === 'risk.assessed') {
      const risk = await db.rpc<RiskContext | null>('agent_risk_context', { p_risk_id: String(event.payload.riskId) })
      if (!risk || !['high', 'severe'].includes(risk.level) || risk.alreadyAlerted) return []
      const template =
        `${simulationPrefix(risk.simulationRunId)}${risk.level.toUpperCase()} flood risk for ${risk.district} district ` +
        `(NIRIKSHA score ${risk.score}). Move away from rivers and low-lying areas and follow official instructions.`
      const message = await composer.compose({
        template,
        audience: 'public',
        mustInclude: [risk.district, ...(risk.simulationRunId ? ['[SIMULATION]'] : [])],
        facts: { district: risk.district, level: risk.level, score: risk.score },
      })
      return [
        {
          actionType: 'sandesh.public_alert',
          targetId: risk.id,
          args: { district: risk.district, body: message.body, composedBy: message.composedBy, language: 'en', factRefs },
          rationale: `${risk.level} risk recorded by NIRIKSHA for ${risk.district}; no public alert in the last 6 hours.`,
          idempotencyKey: `sandesh.alert:${risk.id}`,
        },
      ]
    }

    const reportId = String(event.payload.reportId ?? event.payload.incidentId ?? event.aggregateId)
    const incident = await loadIncident(db, reportId)
    if (!incident) return []
    const prefix = simulationPrefix(incident.report.simulationRunId)
    let template: string | null = null
    let key = ''

    if (event.type === 'incident.assessed' && incident.assessment) {
      template = `${prefix}ABHEDYA update for ${reportId}: your report has been received and assessed as ` +
        `${incident.assessment.priority} priority. Response teams are being coordinated.`
      key = `sandesh.ack:${reportId}`
    } else if (event.type === 'dispatch.committed') {
      template = `${prefix}Help is on the way for ${reportId}: ${String(event.payload.unitName)} has been dispatched.`
      key = `sandesh.dispatch:${String(event.payload.orderId)}`
    } else if (event.type === 'dispatch.stage_changed' && STAGE_TEXT[String(event.payload.status)]) {
      template = `${prefix}Update for ${reportId}: ${String(event.payload.unitName)} ${STAGE_TEXT[String(event.payload.status)]}.`
      key = `sandesh.stage:${String(event.payload.orderId)}:${String(event.payload.status)}`
    } else if (event.type === 'dispatch.resolved') {
      template = `${prefix}Update for ${reportId}: the response mission has been completed. ` +
        `If you still need help, submit a new SANKET report.`
      key = `sandesh.resolved:${String(event.payload.orderId)}`
    }
    if (!template) return []

    const message = await composer.compose({
      template,
      audience: 'citizen',
      mustInclude: [reportId, ...(prefix ? ['[SIMULATION]'] : [])],
      facts: {
        reportId,
        priority: incident.assessment?.priority ?? null,
        unitName: (event.payload.unitName as string | undefined) ?? null,
        status: (event.payload.status as string | undefined) ?? null,
      },
    })
    const action: ProposedAction = {
      actionType: 'sandesh.citizen_update',
      targetId: reportId,
      args: { body: message.body, composedBy: message.composedBy, language: 'en', factRefs },
      rationale: `Citizen update for ${event.type} on ${reportId}.`,
      idempotencyKey: key,
    }
    return [action]
  },
}

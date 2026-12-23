import type { ProposedAction } from '../../packages/contracts/index.ts'
import type { Composer } from '../composer.ts'
import { loadEnvironment, loadIncident, loadQuietArea, simulationPrefix, type Agent } from './types.ts'

interface RiskContext {
  id: string
  district: string
  level: string
  score: number
  reasons: string[]
  observationId?: string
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

    if (event.type === 'area.assessed') {
      // A fixed, in-app check-in for the area's earlier reporters; a person approves before it is
      // sent. No language model: the wording is the same every time.
      const area = await loadQuietArea(db, event.payload.quietAreaId)
      if (!area || area.status === 'closed') return []
      const body = `${simulationPrefix(area.simulationRunId)}ABHEDYA check-in for ${area.locality}: we have not received a report ` +
        `from your area for about ${area.evidence.quietMinutes} minutes. Please tell us whether you and the people with you are safe, ` +
        'using the question in the app. If you are in danger, call 112.'
      return [{
        actionType: 'sandesh.area_checkin',
        targetId: area.latestReportId,
        args: { quietAreaId: area.id, body, factRefs, composedBy: 'template', language: 'en' },
        rationale: `${area.locality} has been silent for ${area.evidence.quietMinutes} min (${area.significance ?? 'unrated'} information gap). ` +
          `Ask its ${area.evidence.reportCount} earlier report(s) in the app whether people are safe. Sent only after a person approves; no SMS.`,
        idempotencyKey: `sandesh.checkin:${area.id}`,
      }]
    }
    if (event.type === 'risk.assessed') {
      const risk = await db.rpc<RiskContext | null>('agent_risk_context', { p_risk_id: String(event.payload.riskId) })
      if (!risk || risk.alreadyAlerted) return []
      // A rainfall indicator from model data: an advisory for an administrator to review, worded so
      // it never claims observed flooding, with any forecast stated separately as a prediction.
      if (risk.level === 'moderate' && risk.observationId) {
        const obs = await db.rpc<{ kind?: string | null; source?: string; latitude?: number | null; longitude?: number | null; metrics?: Record<string, unknown> } | null>(
          'agent_observation_context', { p_observation_id: risk.observationId })
        if (obs?.kind !== 'model_estimate') return []
        const env = await loadEnvironment(db, { latitude: obs.latitude ?? null, longitude: obs.longitude ?? null, simulationRunId: risk.simulationRunId })
        const forecast = env?.forecasts.find((f) => f.metrics.precipitation_next_24h_mm != null)
        const rain = Number(obs.metrics?.precipitation_24h_mm ?? 0)
        const place = String(obs.metrics?.place ?? risk.district)
        const ahead = forecast ? Number(forecast.metrics.precipitation_next_24h_mm) : null
        const template =
          `${simulationPrefix(risk.simulationRunId)}RAIN ADVISORY for ${place}, ${risk.district} district: model estimates show about ${rain} mm of rain in the last 24 hours. ` +
          'This is an estimate, not a measurement, and no flooding has been confirmed. ' +
          (ahead != null ? `Forecast (a prediction): about ${ahead} mm more in the next 24 hours. ` : '') +
          'Avoid rivers and low-lying roads and follow official instructions.'
        const message = await composer.compose({
          template, audience: 'public',
          mustInclude: [risk.district, 'estimate', ...(risk.simulationRunId ? ['[SIMULATION]'] : [])],
          facts: { district: risk.district, place, rain24h: rain, forecast24h: ahead },
        })
        return [{
          actionType: 'sandesh.rain_advisory',
          targetId: risk.id,
          args: { district: risk.district, body: message.body, composedBy: message.composedBy, language: 'en', factRefs, basis: 'model_estimate' },
          rationale: `Moderate rainfall indicator from model estimates for ${place}. Advisory only, for a person to review; it does not claim observed flooding.`,
          idempotencyKey: `sandesh.advisory:${risk.id}`,
        }]
      }
      if (!['high', 'severe'].includes(risk.level)) return []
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

    // Order events go to every active, non-disputed member of the order's incident: one
    // message per recipient report, each keyed so a replay never sends it twice.
    if (event.type === 'dispatch.committed' || event.type === 'dispatch.stage_changed' || event.type === 'dispatch.resolved' || event.type === 'dispatch.cancelled') {
      const orderId = String(event.payload.orderId)
      const status = String(event.payload.status)
      if (event.type === 'dispatch.stage_changed' && !STAGE_TEXT[status]) return []
      const audience = await db.rpc<OrderRecipients | null>('niriksha_order_recipients', { p_order_id: orderId })
      const orderReport = String(event.payload.incidentId ?? event.aggregateId)
      const incidentId = audience?.incidentId ?? null
      const recipients = audience?.recipients?.length ? audience.recipients : [orderReport]
      const actions: ProposedAction[] = []
      for (const recipient of recipients) {
        const incident = await loadIncident(db, recipient)
        if (!incident) continue
        const prefix = simulationPrefix(incident.report.simulationRunId)
        const about = incidentId ? `${recipient} (incident ${incidentId})` : recipient
        const unitName = String(event.payload.unitName)
        let template: string
        let key: string
        if (event.type === 'dispatch.committed') {
          template = `${prefix}Help is on the way for ${about}: ${unitName} has been dispatched.`
          key = `sandesh.dispatch:${orderId}:${recipient}`
        } else if (event.type === 'dispatch.stage_changed') {
          template = `${prefix}Update for ${about}: ${unitName} ${STAGE_TEXT[status]}.`
          key = `sandesh.stage:${orderId}:${status}:${recipient}`
        } else if (event.type === 'dispatch.cancelled') {
          // The cancellation reason is internal; the citizen hears what it means for them.
          template = `${prefix}Update for ${about}: ${unitName} has been stood down. Responders are arranging the next step. ` +
            'If anyone is in danger, call 112.'
          key = `sandesh.cancelled:${orderId}:${recipient}`
        } else {
          template = `${prefix}Update for ${about}: the response mission has been completed. ` +
            'If you still need help, submit a new SANKET report.'
          key = `sandesh.resolved:${incidentId ?? orderId}:${recipient}`
        }
        actions.push(await citizenUpdate(composer, {
          reportId: recipient, incidentId, template, key, factRefs, prefix,
          facts: { reportId: recipient, incidentId, unitName, status, priority: incident.assessment?.priority ?? null },
          rationale: `Citizen update for ${event.type} on order ${orderId}, sent to ${recipient}.`,
        }))
      }
      return actions
    }

    const reportId = String(event.payload.reportId ?? event.payload.incidentId ?? event.aggregateId)
    const incident = await loadIncident(db, reportId)
    if (!incident) return []
    const prefix = simulationPrefix(incident.report.simulationRunId)
    const membership = incident.incident

    if (event.type === 'incident.assessed' && incident.assessment) {
      // The acknowledgement is for the incident's primary report; linked reports get the linked notice instead.
      if (membership && membership.role !== 'primary') return []
      return [await citizenUpdate(composer, {
        reportId, incidentId: membership?.incidentId ?? null, factRefs, prefix,
        template: `${prefix}ABHEDYA update for ${reportId}: your report has been received and assessed as ` +
          `${incident.assessment.priority} priority. Response teams are being coordinated.`,
        key: `sandesh.ack:${reportId}`,
        facts: { reportId, priority: incident.assessment.priority },
        rationale: `Acknowledgement for ${reportId}.`,
      })]
    }

    if (event.type === 'incident.consolidated' && membership && membership.membershipId === Number(event.payload.membershipId)) {
      const cause = String(event.payload.cause)
      if (cause === 'linked' || cause === 'merged') {
        const order = membership.activeOrder
        const response = order
          ? ` ${order.unitName} is already responding (${order.status.replace(/_/g, ' ')}).`
          : ' Responders are coordinating the response.'
        return [await citizenUpdate(composer, {
          reportId, incidentId: membership.incidentId, factRefs, prefix,
          template: `${prefix}ABHEDYA update for ${reportId}: your report has been linked to incident ${membership.incidentId}, ` +
            `which covers the same emergency.${response}`,
          key: `sandesh.linked:${membership.membershipId}`,
          facts: { reportId, incidentId: membership.incidentId, unitName: order?.unitName ?? null, status: order?.status ?? null },
          rationale: `${reportId} was linked to ${membership.incidentId}; one notice instead of a separate acknowledgement.`,
        })]
      }
      if (cause === 'unlinked_new' && event.payload.previousIncidentId) {
        const previous = String(event.payload.previousIncidentId)
        return [await citizenUpdate(composer, {
          reportId, incidentId: membership.incidentId, factRefs, prefix,
          template: `${prefix}Correction for ${reportId}: your report is now tracked separately as incident ${membership.incidentId}. ` +
            `Earlier updates about incident ${previous} no longer apply to it.`,
          key: `sandesh.unlinked:${String(event.payload.previousMembershipId)}`,
          facts: { reportId, incidentId: membership.incidentId, previousIncidentId: previous },
          rationale: `${reportId} was separated from ${previous}; one correction so earlier updates are not misread.`,
        })]
      }
    }
    // incident.primary_changed: no citizen-facing status changes when the primary is replaced.
    return []
  },
}

interface OrderRecipients {
  orderId: string
  incidentId: string
  recipients: string[]
}

interface CitizenUpdate {
  reportId: string
  incidentId: string | null
  template: string
  key: string
  factRefs: string[]
  prefix: string
  facts: Record<string, string | number | null>
  rationale: string
}

async function citizenUpdate(composer: Composer, update: CitizenUpdate): Promise<ProposedAction> {
  const message = await composer.compose({
    template: update.template,
    audience: 'citizen',
    mustInclude: [update.reportId, ...(update.incidentId ? [update.incidentId] : []), ...(update.prefix ? ['[SIMULATION]'] : [])],
    facts: update.facts,
  })
  return {
    actionType: 'sandesh.citizen_update',
    targetId: update.reportId,
    args: {
      body: message.body, composedBy: message.composedBy, language: 'en', factRefs: update.factRefs,
      ...(update.incidentId ? { incidentId: update.incidentId } : {}),
    },
    rationale: update.rationale,
    idempotencyKey: update.key,
  }
}

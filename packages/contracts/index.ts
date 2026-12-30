// ABHEDYA agent contracts: the four agents, the events they consume, the actions
// they may propose, and validation of every proposal before it reaches the
// executor. Shared by the worker, the API and the UI. The database enforces the
// same rules again (execution_policies, guards, core functions).

export const AGENT_NAMES = ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH'] as const
export type AgentName = (typeof AGENT_NAMES)[number]

export interface AgentDefinition {
  name: AgentName
  nativeName: string
  title: string
  responsibility: string
  consumes: EventType[]
  proposes: ActionType[]
}

export const EVENT_TYPES = [
  'observation.recorded',
  'risk.assessed',
  'incident.reported',
  'incident.assessed',
  'incident.verified',
  'incident.consolidated',
  'incident.primary_review_needed',
  'incident.primary_changed',
  'incident.priority_changed',
  'dispatch.committed',
  'dispatch.stage_changed',
  'dispatch.resolved',
  'dispatch.reassigned',
  'dispatch.cancelled',
  'field.reported',
  'area.quiet_detected',
  'area.quiet',
  'area.assessed',
  'action.awaiting_approval',
  'action.escalated',
  'task.dead',
] as const
export type EventType = (typeof EVENT_TYPES)[number]

export const ACTION_TYPES = [
  'niriksha.record_risk',
  'niriksha.consolidate_report',
  'niriksha.replace_primary',
  'niriksha.flag_quiet_area',
  'tatpar.assess_incident',
  'tatpar.verify_incident',
  'tatpar.review_incident_priority',
  'tatpar.assess_quiet_area',
  'raksha.dispatch_unit',
  'raksha.review_response',
  'raksha.no_suitable_unit',
  'raksha.reassign_unit',
  'raksha.reinforce',
  'raksha.suggest_area_check',
  'sandesh.citizen_update',
  'sandesh.public_alert',
  'sandesh.rain_advisory',
  'sandesh.area_checkin',
] as const
export type ActionType = (typeof ACTION_TYPES)[number]

export const EXECUTION_MODES = ['shadow', 'supervised', 'automatic', 'escalation'] as const
export type ExecutionMode = (typeof EXECUTION_MODES)[number]

export const ACTION_STATUSES = [
  'shadowed',
  'awaiting_approval',
  'escalated',
  'executed',
  'failed',
  'rejected',
  'cancelled',
] as const
export type ActionStatus = (typeof ACTION_STATUSES)[number]

export const AGENTS: Record<AgentName, AgentDefinition> = {
  NIRIKSHA: {
    name: 'NIRIKSHA',
    nativeName: 'निरीक्षा',
    title: 'Incident Intelligence',
    responsibility: 'Monitors environmental data, generates risk events and consolidates duplicate reports into incidents.',
    consumes: ['observation.recorded', 'incident.reported', 'incident.primary_review_needed', 'area.quiet_detected'],
    proposes: ['niriksha.record_risk', 'niriksha.consolidate_report', 'niriksha.replace_primary', 'niriksha.flag_quiet_area'],
  },
  TATPAR: {
    name: 'TATPAR',
    nativeName: 'तत्पर',
    title: 'Triage and Assessment',
    responsibility: 'Computes authoritative incident priority and verifies assessed incidents.',
    consumes: ['incident.consolidated', 'incident.assessed', 'incident.primary_changed', 'field.reported', 'area.quiet', 'risk.assessed'],
    proposes: ['tatpar.assess_incident', 'tatpar.verify_incident', 'tatpar.review_incident_priority', 'tatpar.assess_quiet_area'],
  },
  RAKSHA: {
    name: 'RAKSHA',
    nativeName: 'रक्षा',
    title: 'Resource Allocation and Dispatch',
    responsibility: 'Matches available response units to verified incidents and commits dispatches.',
    consumes: ['incident.verified', 'incident.priority_changed', 'field.reported', 'area.assessed'],
    proposes: ['raksha.dispatch_unit', 'raksha.review_response', 'raksha.no_suitable_unit', 'raksha.reassign_unit', 'raksha.reinforce', 'raksha.suggest_area_check'],
  },
  SANDESH: {
    name: 'SANDESH',
    nativeName: 'संदेश',
    title: 'Communication and Alerts',
    responsibility: 'Publishes citizen updates and public alerts built only from verified system facts.',
    consumes: ['incident.assessed', 'incident.consolidated', 'incident.primary_changed', 'dispatch.committed', 'dispatch.stage_changed', 'dispatch.resolved', 'dispatch.cancelled', 'risk.assessed', 'area.assessed'],
    proposes: ['sandesh.citizen_update', 'sandesh.public_alert', 'sandesh.rain_advisory', 'sandesh.area_checkin'],
  },
}

export interface AgentEvent {
  id: number
  type: EventType
  aggregateType: string
  aggregateId: string
  payload: Record<string, unknown>
  simulationRunId: string | null
  createdAt: string
}

export interface ClaimedTask {
  taskId: number
  agent: AgentName
  attempt: number
  maxAttempts: number
  correlationId: string
  event: AgentEvent
}

export interface ProposedAction {
  actionType: ActionType
  targetId: string
  args: Record<string, unknown>
  rationale: string
  idempotencyKey: string
}

export interface ProposalResult {
  ok: boolean
  duplicate?: boolean
  actionId?: string
  status?: ActionStatus
  mode?: ExecutionMode
  code?: string
  message?: string
  result?: Record<string, unknown> | null
  error?: { code?: string; message?: string } | null
}

export const RISK_LEVELS = ['low', 'moderate', 'high', 'severe'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]
export const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const

function isString(value: unknown, max = 2000): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

/** Validates an agent's proposal against its contract. Returns a list of problems (empty when valid). */
export function validateProposal(agent: AgentName, proposal: ProposedAction): string[] {
  const problems: string[] = []
  const args = proposal.args ?? {}
  if (!ACTION_TYPES.includes(proposal.actionType)) problems.push(`unknown action type ${String(proposal.actionType)}`)
  if (!AGENTS[agent].proposes.includes(proposal.actionType)) problems.push(`${agent} may not propose ${proposal.actionType}`)
  if (!isString(proposal.targetId, 200)) problems.push('targetId is required')
  if (!isString(proposal.idempotencyKey, 300)) problems.push('idempotencyKey is required')
  if (typeof proposal.rationale !== 'string' || proposal.rationale.length > 2000) problems.push('rationale must be text')

  switch (proposal.actionType) {
    case 'niriksha.record_risk':
      if (!RISK_LEVELS.includes(args.level as RiskLevel)) problems.push('level must be low, moderate, high or severe')
      if (!Number.isInteger(args.score) || (args.score as number) < 0 || (args.score as number) > 100) problems.push('score must be 0-100')
      if (!Array.isArray(args.reasons)) problems.push('reasons must be a list')
      break
    case 'niriksha.consolidate_report':
      if (!['new', 'link', 'review'].includes(args.decision as string)) problems.push('decision must be new, link or review')
      if (args.decision === 'link' && !isString(args.incidentId, 40)) problems.push('incidentId is required to link')
      break
    case 'niriksha.replace_primary':
      if (args.close !== true && !isString(args.newReportId, 200)) problems.push('newReportId is required unless closing')
      if (!isString(args.reason, 1000)) problems.push('reason is required')
      break
    case 'tatpar.review_incident_priority':
    case 'raksha.review_response':
      if (!isString(args.incidentId, 40)) problems.push('incidentId is required')
      break
    case 'tatpar.assess_incident':
      break
    case 'niriksha.flag_quiet_area':
      if (!Array.isArray(args.evidence) && (typeof args.evidence !== 'object' || args.evidence === null)) problems.push('evidence is required')
      break
    case 'tatpar.assess_quiet_area':
      if (!['high', 'moderate', 'low'].includes(args.significance as string)) problems.push('significance must be high, moderate or low')
      if (!Array.isArray(args.reasons) || args.reasons.length === 0) problems.push('reasons must be listed')
      if (!Number.isInteger(args.quietAreaId)) problems.push('quietAreaId is required')
      break
    case 'raksha.suggest_area_check':
      if (!Number.isInteger(args.quietAreaId)) problems.push('quietAreaId is required')
      break
    case 'tatpar.verify_incident':
      if (!isString(args.note, 1000)) problems.push('note is required')
      break
    case 'raksha.dispatch_unit':
      if (args.unitId !== null && !isString(args.unitId, 200)) problems.push('unitId must be a unit id or null')
      if (!PRIORITIES.includes(args.priority as (typeof PRIORITIES)[number])) problems.push('priority is invalid')
      if (!isString(args.missionBrief, 2000)) problems.push('missionBrief is required')
      if (!Array.isArray(args.requiredCapabilities)) problems.push('requiredCapabilities must be a list')
      break
    case 'sandesh.citizen_update':
    case 'sandesh.public_alert':
    case 'sandesh.rain_advisory':
    case 'sandesh.area_checkin':
      if (!isString(args.body, 600)) problems.push('body is required (max 600 characters)')
      if (!Array.isArray(args.factRefs) || args.factRefs.length === 0) problems.push('factRefs must list the source events')
      if (args.composedBy !== 'template' && args.composedBy !== 'llm') problems.push('composedBy must be template or llm')
      break
  }
  return problems
}

import type { AgentName, ClaimedTask, ProposedAction } from '../../packages/contracts/index.ts'
import type { Composer } from '../composer.ts'
import type { AgentDb } from '../db.ts'

export interface AgentContext {
  db: AgentDb
  composer: Composer
}

/** An agent reads facts and returns proposals. It never writes state itself. */
export interface Agent {
  name: AgentName
  handle(task: ClaimedTask, context: AgentContext): Promise<ProposedAction[]>
}

export interface IncidentContext {
  report: {
    id: string
    category: string
    urgency: string
    status: string
    verificationStatus: string
    district: string
    taluk: string
    locality: string
    latitude: number | null
    longitude: number | null
    assistanceNeeds: string[]
    summary: string
    simulationRunId: string | null
  }
  assessment: { priority: string; score: number; confidence: number; algorithmVersion: string } | null
  priorityOverride: string | null
  activeOrder: { id: string; unitId: string; unitName: string; status: string; priority: string } | null
  latestOrder: { id: string; unitId: string; unitName: string; status: string; outcome: Record<string, unknown> | null } | null
  /** The consolidated incident this report currently belongs to (null until NIRIKSHA has consolidated it). */
  incident: {
    incidentId: string
    status: string
    role: 'primary' | 'linked'
    membershipId: number
    primaryReportId: string | null
    priority: string | null
    prioritySource: string | null
    overrideSupersededBy: string | null
    assistanceNeeds: string[]
    members: Array<{ reportId: string; role: string; membershipId: number; effectivePriority: string | null; counted: boolean }>
    activeOrder: { id: string; priority: string; status: string; unitName: string } | null
  } | null
}

export async function loadIncident(db: AgentDb, reportId: string): Promise<IncidentContext | null> {
  return (await db.rpc<IncidentContext | null>('agent_incident_context', { p_report_id: reportId })) ?? null
}

export function simulationPrefix(simulationRunId: string | null | undefined): string {
  return simulationRunId ? '[SIMULATION] ' : ''
}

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

/**
 * Environmental context near a report (same dataset only). Never throws: a missing function,
 * a failing query or a report without coordinates means "no environmental context".
 */
export async function loadEnvironment(db: AgentDb, report: { latitude: number | null; longitude: number | null; simulationRunId: string | null } | null | undefined) {
  if (!report || report.latitude == null || report.longitude == null) return null
  try {
    return await db.rpc<import('../../packages/environment/index.ts').EnvContext | null>('env_context_near', {
      p_latitude: report.latitude, p_longitude: report.longitude, p_radius_km: 15, p_hours: 6, p_simulation_run_id: report.simulationRunId,
    })
  } catch {
    return null
  }
}

/** Why NIRIKSHA thinks an area went quiet (niriksha_quiet_area_evidence). */
export interface QuietEvidence {
  placeKey: string
  locality: string
  district: string
  latestReportId: string
  reportIds: string[]
  reportCount: number
  firstReportAt: string
  lastReportAt: string
  quietMinutes: number
  lastKnownTrapped: number | null
  incidentIds: string[]
  incidentId: string
  centre: { latitude: number; longitude: number } | null
  risk: { level: string; score: number; reasons: string[]; source: string; kind: string | null; distanceKm: number | null } | null
  access: Array<{ kind: 'blocked_road_report' | 'team_blocked'; reportId?: string; unitId?: string; at: string; summary?: string }>
  simulationRunId: string | null
  unknown: string[]
  clearsWhen: string[]
}

export interface QuietArea {
  id: number
  locality: string
  district: string
  latestReportId: string
  simulationRunId: string | null
  status: 'open' | 'heard_from' | 'closed'
  significance: 'high' | 'moderate' | 'low' | null
  evidence: QuietEvidence
}

export async function loadQuietArea(db: AgentDb, id: unknown): Promise<QuietArea | null> {
  const areaId = Number(id)
  if (!Number.isInteger(areaId)) return null
  return (await db.rpc<QuietArea | null>('agent_quiet_area_context', { p_area_id: areaId })) ?? null
}

/** One line per piece of access evidence. */
export function describeAccess(access: QuietEvidence['access']): string[] {
  return access.map((a) => a.kind === 'blocked_road_report'
    ? `road reported blocked (${a.reportId}${a.summary ? `: "${a.summary}"` : ''})`
    : `team ${a.unitId} reported blocked on the way to ${a.reportId}`)
}

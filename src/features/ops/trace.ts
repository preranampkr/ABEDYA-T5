// Decision trace: how the agents handled one incident, as a causal chain. For each agent proposal:
// what it heard (the event that started it), what it proposed and why, every safety check the
// database ran, the policy that applied, who decided, and what actually happened. Pure and read-only.
import { AGENTS as AGENT_SPECS } from '../../../packages/contracts/index.ts'
import type { ActionRow, EventRow, GuardResult, IncidentHistory } from './model'

export type StepOutcome = 'done' | 'waiting' | 'refused' | 'recorded' | 'rejected' | 'cancelled' | 'failed'

export interface TraceStep {
  id: string
  at: string
  agent: string
  heard: { type: string; at: string } | null
  actionType: string
  target: string
  rationale: string | null
  guards: GuardResult[]
  /** How the execution policy treated it, in plain words. */
  policy: { mode: string; label: string; needsPerson: boolean }
  outcome: { state: StepOutcome; label: string; by: 'agent' | 'person' | null; at: string | null; reason: string | null; failure: string | null }
  simulated: boolean
}

export interface TraceSummary {
  proposals: number
  checks: number
  checksFailed: number
  decidedByPeople: number
  automatic: number
  waiting: number
  refused: number
  /** Consequential actions (dispatch, reassignment, public alert) carried out without a person. Expected 0. */
  consequentialWithoutPerson: number
  agents: string[]
}

const CONSEQUENTIAL = new Set(['raksha.dispatch_unit', 'raksha.reassign_unit', 'sandesh.public_alert'])

const POLICY: Record<string, { label: string; needsPerson: boolean }> = {
  automatic: { label: 'Automatic within policy', needsPerson: false },
  supervised: { label: 'Supervised: a person approves', needsPerson: true },
  escalation: { label: 'Escalated to a person', needsPerson: true },
  shadow: { label: 'Shadow: recorded, not run', needsPerson: false },
  manual: { label: 'Manual: a person acts', needsPerson: true },
}

/** Which agent listens to which event, from the shared contracts. */
const CONSUMES: Record<string, string[]> = Object.fromEntries(
  Object.entries(AGENT_SPECS).map(([agent, spec]) => [agent, [...spec.consumes]]),
)

function outcomeOf(a: ActionRow, decider: (a: ActionRow) => string | null): TraceStep['outcome'] {
  const person = a.decided_by ? decider(a) ?? 'a person' : null
  const failure = a.status === 'failed' ? a.error?.message ?? a.error?.code ?? 'failed' : null
  const base = { at: a.decided_at, reason: a.decision_reason, failure }
  switch (a.status) {
    case 'executed':
      return a.decided_by
        ? { ...base, state: 'done', by: 'person', label: `Approved by ${person}, then carried out` }
        : { ...base, state: 'done', by: 'agent', label: 'Carried out automatically within policy', at: a.decided_at ?? a.created_at }
    case 'awaiting_approval': return { ...base, state: 'waiting', by: null, label: 'Waiting for a person to approve' }
    case 'escalated':
      return (a.guard_results ?? []).some((g) => g.result !== 'pass')
        ? { ...base, state: 'waiting', by: null, label: 'A safety check did not pass, so it was stopped and handed to a person' }
        : { ...base, state: 'waiting', by: null, label: 'Escalated: waiting for a person' }
    case 'rejected': return { ...base, state: 'rejected', by: 'person', label: `Rejected by ${person}` }
    case 'cancelled': return { ...base, state: 'cancelled', by: a.decided_by ? 'person' : null, label: a.decided_by ? `Withdrawn by ${person}` : 'Withdrawn' }
    case 'shadowed': return { ...base, state: 'recorded', by: null, label: 'Recorded only (shadow mode)' }
    case 'failed':
      return a.error?.code === 'stale_consolidation'
        ? { ...base, state: 'refused', by: a.decided_by ? 'person' : 'agent', label: `Refused at the final re-check: the picture changed${a.decided_by ? ` after ${person} approved` : ''}; re-planned` }
        : { ...base, state: 'failed', by: a.decided_by ? 'person' : 'agent', label: 'Refused when carried out; nothing was changed' }
    default: return { ...base, state: 'recorded', by: null, label: a.status }
  }
}

export function buildDecisionTrace(
  actions: ActionRow[],
  events: EventRow[],
  ids: Set<string>,
  decider: (a: ActionRow) => string | null = () => null,
): { steps: TraceStep[]; summary: TraceSummary } {
  const mine = actions.filter((a) => ids.has(a.target_id)).sort((a, b) => a.created_at.localeCompare(b.created_at))
  const ownEvents = events.filter((e) => ids.has(e.aggregate_id)).sort((a, b) => a.created_at.localeCompare(b.created_at))
  const steps: TraceStep[] = mine.map((a) => {
    // The most recent event about this incident that this agent listens to, before the proposal.
    const heard = [...ownEvents].reverse().find((e) => e.created_at <= a.created_at && (CONSUMES[a.agent] ?? []).includes(e.event_type)) ?? null
    const mode = a.resolved_mode ?? 'unknown'
    return {
      id: a.id,
      at: a.created_at,
      agent: a.agent,
      heard: heard ? { type: heard.event_type, at: heard.created_at } : null,
      actionType: a.action_type,
      target: a.target_id,
      rationale: a.rationale,
      guards: a.guard_results ?? [],
      policy: { mode, ...(POLICY[mode] ?? { label: mode, needsPerson: false }) },
      outcome: outcomeOf(a, decider),
      simulated: a.simulated,
    }
  })
  const summary: TraceSummary = {
    proposals: steps.length,
    checks: steps.reduce((n, s) => n + s.guards.length, 0),
    checksFailed: steps.reduce((n, s) => n + s.guards.filter((g) => g.result !== 'pass').length, 0),
    decidedByPeople: steps.filter((s) => s.outcome.by === 'person').length,
    automatic: steps.filter((s) => s.outcome.state === 'done' && s.outcome.by === 'agent').length,
    waiting: steps.filter((s) => s.outcome.state === 'waiting').length,
    refused: steps.filter((s) => ['refused', 'failed'].includes(s.outcome.state)).length,
    consequentialWithoutPerson: steps.filter((s) => CONSEQUENTIAL.has(s.actionType) && s.outcome.state === 'done' && s.outcome.by !== 'person').length,
    agents: [...new Set(steps.map((s) => s.agent))],
  }
  return { steps, summary }
}

/** Plain words for the event an agent reacted to. */
export const EVENT_PHRASE: Record<string, string> = {
  'incident.reported': 'a new report',
  'incident.consolidated': 'the report joined an incident',
  'incident.assessed': 'a priority assessment',
  'incident.verified': 'the incident was verified',
  'incident.priority_changed': 'the priority changed',
  'incident.primary_changed': 'the main report changed',
  'incident.primary_review_needed': 'the main report needs review',
  'dispatch.committed': 'a team was dispatched',
  'dispatch.stage_changed': 'the team moved to a new stage',
  'dispatch.resolved': 'the rescue was completed',
  'dispatch.cancelled': 'the dispatch was cancelled',
  'field.reported': 'a field update from the responder',
  'risk.assessed': 'an area risk assessment',
  'observation.recorded': 'an environmental reading',
}

/** Who decided an action, read from the incident history ("... by NAME"); null when the history does not say. */
export function deciderFrom(history: IncidentHistory | null) {
  return (a: ActionRow): string | null => {
    const item = history?.items.find((i) => i.kind === 'decision' && i.title === a.action_type && (i as { proposedAt?: string }).proposedAt === a.created_at)
    const match = item?.approval?.match(/ by (.+)$/)
    return match ? match[1] : null
  }
}

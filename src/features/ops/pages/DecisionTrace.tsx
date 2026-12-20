import { useMemo } from 'react'
import { ArrowDown, CheckCircle2, Clock3, ShieldAlert, ShieldCheck, UserCheck, XCircle } from 'lucide-react'
import { useOps } from '../OpsContext'
import type { ActionRow, IncidentHistory, IncidentView } from '../model'
import { actionPhrase, AGENT_IDENTITY } from '../identity'
import { buildDecisionTrace, EVENT_PHRASE, type TraceStep } from '../trace'
import { Panel, SimTag } from '../ui'

const OUTCOME_ICON = { done: CheckCircle2, waiting: Clock3, refused: ShieldAlert, failed: XCircle, rejected: XCircle, cancelled: XCircle, recorded: Clock3 } as const
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** The name of the person who decided an action, from the server-assembled history. */
function deciderFrom(history: IncidentHistory | null) {
  return (a: ActionRow): string | null => {
    const item = history?.items.find((i) => i.kind === 'decision' && i.title === a.action_type && (i as { proposedAt?: string }).proposedAt === a.created_at)
    const match = item?.approval?.match(/ by (.+)$/)
    return match ? match[1] : null
  }
}

/**
 * How the agents handled this incident, in order: what each one heard, what it proposed and why,
 * the safety checks the database ran, the policy that applied, and who decided. Read-only.
 */
export function DecisionTrace({ incident, history }: { incident: IncidentView; history: IncidentHistory | null }) {
  const { snapshot } = useOps()
  const trace = useMemo(() => {
    const ids = new Set([incident.id, ...incident.history.map((m) => m.report_id), ...incident.orders.map((o) => o.id)])
    return buildDecisionTrace(snapshot.actions ?? [], snapshot.events ?? [], ids, deciderFrom(history))
  }, [incident, snapshot.actions, snapshot.events, history])
  const { steps, summary } = trace

  return (
    <Panel title="Decision trace" subtitle="How the agents handled this incident: what each heard, proposed and checked, and who decided"
      empty={steps.length === 0} emptyText="No agent has acted on this incident yet.">
      <ul className="ops-trace-summary" aria-label="Summary">
        <li><strong>{summary.proposals}</strong> proposals by {summary.agents.length} agent{summary.agents.length === 1 ? '' : 's'}</li>
        <li><strong>{summary.checks}</strong> safety checks run{summary.checksFailed > 0 && <>, <strong className="is-bad">{summary.checksFailed}</strong> did not pass</>}</li>
        <li><strong>{summary.decidedByPeople}</strong> decided by a person · <strong>{summary.automatic}</strong> automatic within policy</li>
        {summary.waiting > 0 && <li className="is-warn"><strong>{summary.waiting}</strong> waiting for a person</li>}
        {summary.refused > 0 && <li className="is-bad"><strong>{summary.refused}</strong> refused at the final re-check</li>}
        <li className={summary.consequentialWithoutPerson === 0 ? 'is-ok' : 'is-bad'}>
          <ShieldCheck size={14} aria-hidden="true" /> <strong>{summary.consequentialWithoutPerson}</strong> rescues or public alerts without a person
        </li>
      </ul>
      <ol className="ops-trace">
        {steps.map((s, i) => <Step key={s.id} step={s} last={i === steps.length - 1} />)}
      </ol>
    </Panel>
  )
}

function Step({ step: s, last }: { step: TraceStep; last: boolean }) {
  const Icon = AGENT_IDENTITY[s.agent]?.icon
  const OutcomeIcon = OUTCOME_ICON[s.outcome.state]
  const failed = s.guards.filter((g) => g.result !== 'pass')
  return (
    <li className={`ops-trace-step is-${s.outcome.state}`} data-agent={s.agent}>
      <div className="ops-trace-rail" aria-hidden="true">
        <span className="ops-trace-dot">{Icon && <Icon size={14} />}</span>
        {!last && <span className="ops-trace-line"><ArrowDown size={12} /></span>}
      </div>
      <div className="ops-trace-body">
        <p className="ops-trace-head">
          <time dateTime={s.at}>{time(s.at)}</time>
          <strong className="ops-trace-agent">{s.agent}</strong>
          {s.heard && <span className="ops-muted">heard {EVENT_PHRASE[s.heard.type] ?? s.heard.type} →</span>}
          <strong>{actionPhrase(s.actionType)}</strong>
          <code className="ops-muted">{s.target}</code>
          {s.simulated && <SimTag simulated />}
        </p>
        {s.rationale && (
          <details className="ops-trace-why">
            <summary>{s.rationale.length > 160 ? `${s.rationale.slice(0, 160)}…` : s.rationale}</summary>
            {s.rationale.length > 160 && <p>{s.rationale}</p>}
          </details>
        )}
        {s.guards.length > 0 && (
          <ul className="ops-guards" aria-label={`Safety checks: ${s.guards.length - failed.length} of ${s.guards.length} passed`}>
            {s.guards.map((g, i) => (
              <li key={`${g.guard}-${i}`} className={`ops-guard-${g.result}`} title={g.detail ? JSON.stringify(g.detail) : undefined}>
                <span aria-hidden="true">{g.result === 'pass' ? '✓' : g.result === 'fail' ? '✕' : '?'}</span> {g.guard.replace(/_/g, ' ')}
              </li>
            ))}
          </ul>
        )}
        <p className="ops-trace-outcome">
          <span className={`ops-tag ${s.policy.needsPerson ? 'ops-tag-warn' : ''}`}>{s.policy.needsPerson && <UserCheck size={12} aria-hidden="true" />} {s.policy.label}</span>
          <span className={`ops-trace-result is-${s.outcome.state}`}><OutcomeIcon size={14} aria-hidden="true" /> {s.outcome.label}{s.outcome.at && s.outcome.state !== 'waiting' ? ` · ${time(s.outcome.at)}` : ''}</span>
        </p>
        {s.outcome.reason && <p className="ops-muted">Reason given: {s.outcome.reason}</p>}
        {s.outcome.failure && s.outcome.state !== 'refused' && <p className="ops-state-error">{s.outcome.failure}</p>}
      </div>
    </li>
  )
}

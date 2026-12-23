import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { useOps } from '../OpsContext'
import { actionPhrase, AGENT_IDENTITY } from '../identity'
import {
  actionStatus, AGENT_ORDER, dispatchRange, FIELD_STATUS_LABEL, fieldReportsFor, inScope, isPendingDecision, messageDelivery, suppliesFor, summariseAgents,
  type ActionRow, type IncidentView,
} from '../model'
import { DecisionCard } from '../ui'
import { agentLedger, ledgerState, orderStage, type LedgerState, type UngroupedRow } from './model'
import { Mark, PriorityMark, SectionHead } from './parts'
import { clock, PRIORITY_WORD } from './format'

const LEDGER_WORD: Record<LedgerState, string> = { waiting: 'Waiting', done: 'Done', refused: 'Refused', rejected: 'Rejected', proposed: 'Proposed only', cancelled: 'Cancelled' }
const LEDGER_TONE: Record<LedgerState, 'wait' | 'ok' | 'bad' | 'plain'> = { waiting: 'wait', done: 'ok', refused: 'bad', rejected: 'plain', proposed: 'plain', cancelled: 'plain' }

/** One agent's proposals for this incident, newest first, each with its plain outcome. */
function Ledger({ actions, decider }: { actions: ActionRow[]; decider: (a: ActionRow) => string | null }) {
  if (actions.length === 0) return <p className="cx-quiet">No proposals for this incident.</p>
  return (
    <ol className="cx-ledger">
      {actions.map((a) => {
        const state = ledgerState(a)
        const who = decider(a) ?? (a.decided_by ? 'a person' : null)
        const checks = a.guard_results ?? []
        const failed = checks.filter((g) => g.result !== 'pass').length
        return (
          <li key={a.id} className={`is-${state}`}>
            <div className="cx-ledger-top">
              <time dateTime={a.created_at}>{clock(a.created_at)}</time>
              <strong>{actionPhrase(a.action_type)}</strong>
              <Mark tone={LEDGER_TONE[state]}>{LEDGER_WORD[state]}</Mark>
            </div>
            <p className="cx-ledger-meta">
              {checks.length > 0 && <span className={failed ? 'is-bad' : ''}>{checks.length - failed}/{checks.length} checks passed</span>}
              <span>{a.resolved_mode}</span>
              {state === 'done' && <span>{who ? `approved by ${who}` : a.executed_by_kind === 'agent' ? 'within policy' : 'carried out'}{a.decided_at ? ` · ${clock(a.decided_at)}` : ''}</span>}
              {state === 'refused' && <span>{a.error?.message ?? (a.result as { result?: { message?: string } } | null)?.result?.message ?? actionStatus(a.status).label}</span>}
              {state === 'rejected' && who && <span>by {who}</span>}
            </p>
            {a.rationale && <details className="cx-why"><summary>Rationale</summary><p>{a.rationale}</p></details>}
          </li>
        )
      })}
    </ol>
  )
}

function Niriksha({ incident }: { incident: IncidentView }) {
  const { snapshot } = useOps()
  const pending = incident.candidates.filter((c) => c.decision === 'pending')
  return (
    <>
      <h4 className="cx-sub">Reports in this incident <span>{incident.members.length}</span></h4>
      <ul className="cx-rows">
        {incident.members.map((m) => (
          <li key={m.membership.id}>
            <span className="cx-id">{m.membership.report_id}</span>
            <span>{m.membership.role === 'primary' ? 'Main report' : 'Linked'} · {m.membership.linked_by_label}{m.membership.score !== null ? ` · match ${Math.round(m.membership.score * 100)}%` : ''}</span>
            {(snapshot.unverified ?? []).includes(m.membership.report_id) && <Mark tone="wait">ID unverified</Mark>}
          </li>
        ))}
      </ul>
      {pending.length > 0 && (
        <>
          <h4 className="cx-sub">Waiting for a person to compare <span>{pending.length}</span></h4>
          <ul className="cx-rows">
            {pending.map((c) => {
              const reasons = Array.isArray(c.reasons) ? (c.reasons as unknown[]).filter((r): r is string => typeof r === 'string') : []
              const contradicts = reasons.some((r) => r.startsWith('conflicting details'))
              return (
                <li key={c.id}>
                  <span className="cx-id">{c.report_id}</span>
                  <span>{c.band === 'review' ? 'Likely duplicate' : 'Possibly related'}{c.score !== null ? ` · ${Math.round(c.score * 100)}%` : ''}{reasons.length ? ` · ${reasons.slice(0, 2).join('; ')}` : ''}</span>
                  {contradicts && <Mark tone="bad">Contradicts</Mark>}
                </li>
              )
            })}
          </ul>
        </>
      )}
    </>
  )
}

function Tatpar({ incident }: { incident: IncidentView }) {
  const report = incident.primary?.report ?? null
  const live = report?.analysis ?? null
  const stored = incident.primary?.analysis ?? null
  const override = report?.priorityOverride ?? null
  if (!live && !stored) return <p className="cx-quiet">Not assessed yet.</p>
  const max = Math.max(1, ...(live?.factors ?? []).map((f) => Math.abs(f.points)))
  return (
    <>
      <dl className="cx-score">
        <div><dt>Priority</dt><dd className={`is-${incident.priority ?? 'none'}`}><PriorityMark priority={incident.priority} size={13} />{incident.priority ? PRIORITY_WORD[incident.priority] : '–'}</dd></div>
        <div><dt>Score</dt><dd>{live?.score ?? stored?.score}</dd></div>
        <div><dt>Confidence</dt><dd>{Math.round((live?.confidence ?? stored?.confidence ?? 0) * 100)}%</dd></div>
        <div><dt>Model</dt><dd className="is-small">{live?.algorithmVersion ?? stored?.algorithm_version}</dd></div>
      </dl>
      {override && <p className="cx-note is-wait">Priority set by {override.by} to {override.priority}: “{override.reason}”</p>}
      {live?.reviewRequired && <p className="cx-note is-wait">Review required: {(live.reviewReasons ?? []).join('; ')}</p>}
      {live && live.factors.length > 0 && (
        <>
          <h4 className="cx-sub">Contributing evidence <span>points</span></h4>
          <ul className="cx-factors">
            {live.factors.map((f, i) => (
              <li key={f.key ?? `${f.label}-${i}`} title={f.explanation}>
                <span className="cx-factor-label">{f.label}</span>
                <span className="cx-factor-bar"><i style={{ width: `${(Math.abs(f.points) / max) * 100}%` }} className={f.points < 0 ? 'is-neg' : ''} /></span>
                <span className="cx-factor-pts">{f.points >= 0 ? '+' : ''}{f.points}</span>
              </li>
            ))}
          </ul>
          {(live.unknownFactors ?? []).length > 0 && <p className="cx-quiet">Not known: {live.unknownFactors!.map((f) => f.label).join(', ')}</p>}
        </>
      )}
    </>
  )
}

function Raksha({ incident }: { incident: IncidentView }) {
  const { snapshot } = useOps()
  const order = incident.activeOrder
  const proposal = incident.actions.filter((a) => a.action_type === 'raksha.dispatch_unit').sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  const args = (proposal?.args ?? {}) as { unitId?: string; requiredCapabilities?: string[]; missingCapabilities?: string[]; alternatives?: Array<{ id: string; name: string; distanceKm: number | null; matched: number }> }
  const unitName = (id?: string) => (snapshot.units ?? []).find((u) => u.id === id)?.name ?? id ?? '–'
  const range = proposal ? dispatchRange(proposal) : null
  const field = fieldReportsFor(snapshot.field, order?.id).slice(0, 3)
  const supplies = suppliesFor(snapshot.field, order?.unit_id)
  return (
    <>
      {order ? (
        <div className="cx-order">
          <p><strong>{order.unit_name}</strong> <Mark tone="ok">{orderStage(order.status)}</Mark></p>
          <p className="cx-quiet">Dispatched {clock(order.dispatched_at)} by {order.assigned_by} · {order.id}</p>
          {field.length > 0 && <ul className="cx-rows">{field.map((f) => <li key={f.id}><span className={f.status === 'blocked' ? 'is-bad' : ''}>{FIELD_STATUS_LABEL[f.status]}</span><span>{f.note ?? ''}{f.rescued_count !== null ? ` · ${f.rescued_count} rescued` : ''} · {f.actor_label} {clock(f.created_at, false)}</span></li>)}</ul>}
          {supplies && <p className="cx-quiet">Supplies (reported): {Object.entries(supplies.items).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · ') || 'none listed'}</p>}
        </div>
      ) : <p className="cx-quiet">No unit dispatched.</p>}
      {proposal && (
        <>
          <h4 className="cx-sub">Latest proposal <span>{actionStatus(proposal.status).label}</span></h4>
          <dl className="cx-kv">
            <div><dt>Unit</dt><dd>{unitName(args.unitId)}</dd></div>
            <div><dt>Distance</dt><dd>{range?.kind === 'in_range' || range?.kind === 'out_of_range' ? `${range.km} km straight line${range.kind === 'out_of_range' ? ` · over the ${range.limitKm} km limit` : ''}` : 'unknown'}</dd></div>
            <div><dt>Needs</dt><dd>{(args.requiredCapabilities ?? []).join(', ') || 'general response'}</dd></div>
            {(args.missingCapabilities ?? []).length > 0 && <div><dt>Missing</dt><dd className="is-bad">{args.missingCapabilities!.join(', ')}</dd></div>}
          </dl>
          {(args.alternatives ?? []).length > 0 && (
            <ul className="cx-rows">{args.alternatives!.map((a) => <li key={a.id}><span>Alternative</span><span>{a.name} · {a.distanceKm ?? '?'} km · {a.matched} capability match</span></li>)}</ul>
          )}
        </>
      )}
    </>
  )
}

function Sandesh({ incident }: { incident: IncidentView }) {
  const { snapshot } = useOps()
  return (
    <>
      <p className="cx-note">In-app only. Nothing is sent by SMS or email.</p>
      {incident.messages.length === 0 ? <p className="cx-quiet">No messages for this incident.</p> : (
        <ul className="cx-msgs">
          {incident.messages.slice(0, 6).map((m) => {
            const d = messageDelivery(m, snapshot.notified)
            return (
              <li key={m.id}>
                <p>{m.body}</p>
                <span><time dateTime={m.published_at}>{clock(m.published_at)}</time> · <span className={`is-${d.tone}`}>{d.label}</span></span>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}

const BODY: Record<string, (p: { incident: IncidentView }) => React.ReactElement> = { NIRIKSHA: Niriksha, TATPAR: Tatpar, RAKSHA: Raksha, SANDESH: Sandesh }

/** With nothing selected: the agents' liveness and every decision waiting for a person. */
function Overview() {
  const { snapshot, now, scope } = useOps()
  const agents = summariseAgents(snapshot, now)
  const waiting = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(a.simulated, scope))
  const waitingBy = (agent: string) => waiting.filter((a) => a.agent === agent).length
  return (
    <div className="cx-intel-body">
      <h4 className="cx-sub">Agents</h4>
      <ul className="cx-agents">
        {agents.map((a) => (
          <li key={a.agent} data-agent={a.agent}>
            <i className={`cx-dot is-${a.heartbeat === 'live' ? 'ok' : a.heartbeat === 'never' ? 'plain' : 'bad'}`} aria-hidden="true" />
            <strong>{a.agent}</strong>
            <span>{AGENT_IDENTITY[a.agent]?.short}</span>
            <span className="cx-agents-n">{waitingBy(a.agent) > 0 ? <Mark tone="wait">{waitingBy(a.agent)} waiting</Mark> : a.dead > 0 ? <Mark tone="bad">{a.dead} failed</Mark> : <Mark>{a.heartbeat === 'live' ? 'live' : a.heartbeat}</Mark>}</span>
          </li>
        ))}
      </ul>
      <h4 className="cx-sub">Waiting for a person <span>{waiting.length}</span></h4>
      {waiting.length === 0 ? <p className="cx-quiet">Nothing is waiting. Select an incident to inspect it.</p>
        : <p className="cx-quiet">Select an incident marked “Awaiting person” to decide, or open the <Link className="ops-link" to="/ops/orchestrator">approval queue</Link>.</p>}
    </div>
  )
}

/**
 * 03: the agents' view of the selected incident. Decisions waiting for a person sit on top; each
 * agent's tab shows what it read, what it proposed, and what happened to each proposal.
 */
export default function Intel({ incident, decider, loose = null }: { incident: IncidentView | null; decider: (a: ActionRow) => string | null; loose?: UngroupedRow | null }) {
  const [tab, setTab] = useState<string>('NIRIKSHA')
  const { mode } = useOps()
  if (!incident && loose) {
    const r = loose.report
    return (
      <section className="cx-panel cx-intel" aria-labelledby="cx-intel-title">
        <SectionHead no="03" title="Agent intelligence" id="cx-intel-title" aside={r.id} />
        <div className="cx-intel-body">
          <div className="cx-subject">
            <p className="cx-kicker">Report · {r.urgency} urgency · not in an incident yet{r.dataset === 'simulation' ? ' · simulated' : ''}</p>
            <h3>{r.summary}</h3>
            <p className="cx-quiet">{[r.locality, r.district].filter(Boolean).join(' · ') || 'Location not reported'} · {r.category.replace(/_/g, ' ')} · received {clock(r.createdAt)}</p>
          </div>
          <p className="cx-note">NIRIKSHA decides whether this report is a new incident or part of an existing one. Until a person approves, nothing else happens to it: no severity, no dispatch.</p>
          {loose.decisions.length > 0 ? (
            <div className="cx-decide" aria-label="Waiting for your decision">
              <h4 className="cx-sub is-wait">Waiting for your decision <span>{loose.decisions.length}</span></h4>
              {loose.decisions.map((a) => <DecisionCard key={a.id} action={a} />)}
            </div>
          ) : <p className="cx-quiet">No proposal yet: NIRIKSHA has not finished reading this report.</p>}
        </div>
      </section>
    )
  }
  if (!incident) {
    return (
      <section className="cx-panel cx-intel" aria-labelledby="cx-intel-title">
        <SectionHead no="03" title="Agent intelligence" id="cx-intel-title" aside="System" />
        <Overview />
      </section>
    )
  }
  const report = incident.primary?.report ?? null
  const Body = BODY[tab]
  return (
    <section className="cx-panel cx-intel" aria-labelledby="cx-intel-title">
      <SectionHead no="03" title="Agent intelligence" id="cx-intel-title" aside={incident.id} />
      <div className="cx-intel-body">
        <div className="cx-subject">
          <p className="cx-kicker"><PriorityMark priority={incident.priority} size={12} /> {incident.priority ? PRIORITY_WORD[incident.priority] : 'Unassessed'} · {incident.status.replace(/_/g, ' ')}{incident.simulated ? ' · simulated' : ''}</p>
          <h3>{report?.summary ?? incident.id}</h3>
          <p className="cx-quiet">{[incident.location?.label, incident.location?.locality, incident.location?.taluk].filter(Boolean).join(' · ') || 'Location not reported'}</p>
        </div>

        {incident.pendingDecisions.length > 0 && (
          <div className="cx-decide" aria-label="Waiting for your decision">
            <h4 className="cx-sub is-wait">Waiting for your decision <span>{incident.pendingDecisions.length}</span></h4>
            {incident.pendingDecisions.map((a) => <DecisionCard key={a.id} action={a} />)}
          </div>
        )}

        <div className="cx-tabs" role="tablist" aria-label="Agents">
          {AGENT_ORDER.map((agent, i) => {
            const l = agentLedger(incident, agent)
            return (
              <button key={agent} type="button" role="tab" id={`cx-tab-${agent}`} aria-selected={tab === agent} aria-controls="cx-tabpanel" data-agent={agent}
                tabIndex={tab === agent ? 0 : -1} onClick={() => setTab(agent)}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
                  const next = AGENT_ORDER[(i + (e.key === 'ArrowRight' ? 1 : AGENT_ORDER.length - 1)) % AGENT_ORDER.length]
                  setTab(next)
                  document.getElementById(`cx-tab-${next}`)?.focus()
                }}>
                <span className="cx-tab-no">A{i + 1}</span>{agent}
                {l.counts.waiting > 0 ? <em className="is-wait">{l.counts.waiting}</em> : l.counts.refused > 0 ? <em className="is-bad">{l.counts.refused}</em> : <em>{l.actions.length}</em>}
              </button>
            )
          })}
        </div>
        <div className="cx-tabpanel" role="tabpanel" id="cx-tabpanel" aria-labelledby={`cx-tab-${tab}`} data-agent={tab}>
          <p className="cx-role">{AGENT_IDENTITY[tab]?.role}</p>
          <Body incident={incident} />
          <h4 className="cx-sub">Proposals and outcomes</h4>
          <Ledger actions={agentLedger(incident, tab).actions} decider={decider} />
        </div>

        <Link className="cx-open" to={`/ops/incidents/${encodeURIComponent(incident.id)}${mode === 'live_demo' ? '' : `?mode=${mode}`}`}>Full incident record and decision trace <ArrowRight size={14} aria-hidden="true" /></Link>
      </div>
    </section>
  )
}

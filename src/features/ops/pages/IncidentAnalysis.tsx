import { useState } from 'react'
import { AlertTriangle, CheckCircle2, CircleDashed, CircleHelp, Clock3, GitCompare, ShieldAlert } from 'lucide-react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import { buildTimeline, mergeTimeline, workflowStages, type CandidateClarification, type IncidentHistory, type IncidentPicture, type IncidentView, type DimensionName, type DimensionVerdict, type ReportComparison, type TimelineKind, type Verdict } from '../model'
import { Age, Empty, Panel, SimTag } from '../ui'

const pct = (v: number) => `${Math.round(v * 100)}%`
const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`

/**
 * NIRIKSHA's picture of the incident: how its reports agree, disagree, corroborate each other
 * or stand alone. Built by the server from the reports only; nothing here is inferred in the browser.
 */
export function ConflictPanel({ incidentId, picture, loading, error }: { incidentId: string; picture: IncidentPicture | null; loading: boolean; error: string | null }) {
  const { run, busy } = useOps()
  const [failure, setFailure] = useState<string | null>(null)
  return (
    <Panel agent="NIRIKSHA" title="What the reports say" subtitle="NIRIKSHA's comparison of this incident's reports: agreements, contradictions and what is still unconfirmed"
      loading={loading} error={error}>
      {!picture && !loading && !error && (
        <div className="ops-stack">
          <p className="ops-muted">No comparison recorded yet. NIRIKSHA records one when a report joins or leaves the incident, or is verified.</p>
          <div>
            <button type="button" className="ops-btn ops-btn-neutral" disabled={busy !== null}
              onClick={async () => setFailure(await run('compare', () => ops.refreshIncidentPicture(incidentId)))}>
              <GitCompare size={14} aria-hidden="true" /> Compare reports now
            </button>
          </div>
          {failure && <p className="ops-state ops-state-error" role="alert">{failure}</p>}
        </div>
      )}
      {picture && (
        <div className="ops-stack">
          <p className="ops-picture-summary">{picture.summary}</p>
          {picture.reviewRequired
            ? <p className="ops-picture-review"><ShieldAlert size={15} aria-hidden="true" /> <strong>Needs a person to check:</strong> {picture.reviewReasons.join(' · ')}</p>
            : <p className="ops-muted"><CheckCircle2 size={14} aria-hidden="true" /> Nothing here needs checking.</p>}

          {(picture.pendingReviews ?? []).length > 0 && (
            <section className="ops-pending-reviews">
              <h3 className="ops-h3"><ShieldAlert size={14} aria-hidden="true" /> Waiting for a match review</h3>
              <ul className="ops-list ops-list-compact">
                {(picture.pendingReviews ?? []).map((p) => (
                  <li key={p.candidateId}>
                    <code>{p.reportId}</code> {p.contradicts ? 'contradicts this incident' : 'may belong to this incident'}{p.score !== null ? ` · match ${Number(p.score).toFixed(2)}` : ''}
                    {p.conflicts.length > 0 && (
                      <ul className="ops-list ops-list-compact">
                        {p.conflicts.map((c) => <li key={c.statement}><span className={`ops-tag ${c.severity === 'hard' ? 'ops-tag-bad' : ''}`}>{c.severity === 'hard' ? 'Contradiction' : 'Disagreement'}</span> {c.statement}</li>)}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
              <p className="ops-muted">Decide each one in NIRIKSHA intelligence below (same incident or different incidents). Nothing is merged until a person decides.</p>
            </section>
          )}

          {picture.conflicts.length > 0 && (
            <section>
              <h3 className="ops-h3"><AlertTriangle size={14} aria-hidden="true" /> Conflicting information</h3>
              <ul className="ops-list ops-list-compact">
                {picture.conflicts.map((c) => (
                  <li key={c.statement}>
                    <span className={`ops-tag ${c.severity === 'hard' ? 'ops-tag-bad' : ''}`}>{c.severity === 'hard' ? 'Contradiction' : 'Disagreement'}</span> {c.statement}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="ops-grid ops-grid-2">
            <FactList title="Confirmed by several reporters" items={picture.corroborated.map((c) => c.statement)} empty={picture.reportCount > 1 ? 'Nothing is confirmed by more than one reporter.' : 'Only one report so far.'} />
            <FactList title="Only one unverified report says" items={picture.unverifiedClaims.map((c) => c.statement)} empty="No single-source claims." icon />
            <FactList title="Every report agrees" items={picture.commonFindings} empty={picture.reportCount > 1 ? 'No detail is shared by every report.' : 'Only one report so far.'} />
            <FactList title="Still unknown" items={picture.missing} empty="Nothing important is missing." icon />
          </div>

          <details>
            <summary>Confidence {pct(picture.confidence.value)} · {picture.reportCount} report{picture.reportCount === 1 ? '' : 's'} from {picture.reporterCount} reporter{picture.reporterCount === 1 ? '' : 's'}</summary>
            <ul className="ops-list ops-list-compact">
              {picture.confidence.factors.map((f) => <li key={f.factor}><code>{signed(f.delta)}</code> {f.factor}: {f.explanation}</li>)}
            </ul>
            <h3 className="ops-h3">Why each report is here</h3>
            <ul className="ops-list ops-list-compact">
              {picture.reports.map((r) => (
                <li key={r.reportId}>
                  <code>{r.reportId}</code> {r.role} · {r.cause.replace(/_/g, ' ')} by {r.linkedBy}{r.score !== null ? ` · match ${Number(r.score).toFixed(2)}` : ''}
                  {r.identityUnverified && <span className="ops-tag">identity unverified</span>}
                  {r.whyLinked.length > 0 && <p className="ops-muted">{r.whyLinked.join(' · ')}</p>}
                </li>
              ))}
            </ul>
          </details>
          <p className="ops-muted">Recorded <Age at={picture.computedAt} /> after {picture.cause.replace(/_/g, ' ')} · {picture.versions} version{picture.versions === 1 ? '' : 's'} kept in the timeline.</p>
        </div>
      )}
    </Panel>
  )
}

function FactList({ title, items, empty, icon }: { title: string; items: string[]; empty: string; icon?: boolean }) {
  return (
    <section>
      <h3 className="ops-h3">{icon && <CircleHelp size={14} aria-hidden="true" />} {title}</h3>
      {items.length === 0 ? <p className="ops-muted">{empty}</p> : <ul className="ops-list ops-list-compact">{items.map((s) => <li key={s}>{s}</li>)}</ul>}
    </section>
  )
}

const KINDS: Array<[TimelineKind | 'all', string]> = [
  ['all', 'Everything'], ['report', 'Reports'], ['membership', 'Grouping'], ['picture', 'Report comparison'],
  ['decision', 'Agent proposals and decisions'], ['status', 'Status changes'], ['order', 'Dispatch'], ['claim', 'Responder'],
  ['field', 'Field reports'], ['message', 'SANDESH messages'], ['notification', 'Citizen notifications'], ['dismissal', 'Dismissals'], ['event', 'System events'],
]

/** One chronological record of the incident, newest first, with who did what and what came of it. */
export function IncidentTimeline({ incident, history, error }: { incident: IncidentView; history: IncidentHistory | null; error: string | null }) {
  const { snapshot } = useOps()
  const [kind, setKind] = useState<TimelineKind | 'all'>('all')
  const all = mergeTimeline(buildTimeline(incident, snapshot.events ?? []), history, incident.simulated)
  const entries = all.filter((e) => kind === 'all' || e.kind === kind)
  return (
    <Panel title="Timeline" subtitle="Everything recorded about this incident, newest first" error={error} actions={
      <label className="ops-filter"><span>Show</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as TimelineKind | 'all')}>
          {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </label>
    } empty={entries.length === 0} emptyText="Nothing recorded yet.">
      {!history && !error && <p className="ops-muted">Loading decisions, field reports and notifications…</p>}
      <ol className="ops-timeline">
        {entries.map((e, i) => (
          <li key={`${e.at}-${e.kind}-${i}`} className={`ops-tl-${e.tone}`}>
            <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
            <div>
              <strong>{e.title}</strong> {e.simulated && <SimTag simulated />}
              {e.actor && <span className="ops-muted"> · {e.actor}</span>}
              {e.ref && <span className="ops-muted"> · <code>{e.ref}</code></span>}
              {(e.approval || e.outcome) && (
                <p className="ops-tl-meta">
                  {e.approval && <span className="ops-tag">{e.approval}</span>}
                  {e.outcome && e.outcome !== e.approval && !(e.approval ?? '').startsWith(e.outcome) && <span className="ops-tag ops-tag-real">{e.outcome}</span>}
                </p>
              )}
              {e.reason && <p className="ops-muted">Reason: {e.reason}</p>}
              {e.failure && <p className="ops-state-error">Failed: {e.failure}</p>}
              {e.detail && <p className="ops-muted">{e.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
    </Panel>
  )
}

/** The comparison behind a NIRIKSHA match review, loaded when a person asks for it. */
export function CandidateComparison({ candidateId }: { candidateId: number }) {
  const [state, setState] = useState<{ data: ReportComparison | null; error: string | null; open: boolean; loading: boolean }>({ data: null, error: null, open: false, loading: false })
  const [answers, setAnswers] = useState<CandidateClarification[] | null>(null)
  const load = async () => {
    setState((s) => ({ ...s, open: true, loading: true }))
    // The reporters' answers are optional context: the comparison shows even if they cannot be read.
    ops.candidateClarifications(candidateId).then((a) => setAnswers(a ?? [])).catch(() => setAnswers(null))
    try { setState({ data: await ops.candidateComparison(candidateId), error: null, open: true, loading: false }) }
    catch (e) { setState({ data: null, error: e instanceof Error ? e.message : 'Could not compare', open: true, loading: false }) }
  }
  if (!state.open) return <button type="button" className="ops-btn ops-btn-ghost" onClick={() => void load()}><GitCompare size={14} aria-hidden="true" /> Compare details</button>
  if (state.loading) return <p className="ops-muted">Comparing…</p>
  if (state.error) return <p className="ops-state-error">{state.error}</p>
  const c = state.data
  if (!c) return <Empty>Nothing to compare.</Empty>
  const contradictions = [...c.conflicts, ...c.incidentConflicts.filter((x) => !c.conflicts.some((y) => y.statement === x.statement))]
  const RELATION = { corroborating: 'Corroborating', contradicting: 'Contradicting', unrelated: 'Probably unrelated', insufficient_evidence: 'Not enough evidence' } as const
  return (
    <div className="ops-compare-result">
      {c.relationship && <p><span className={`ops-tag ${c.relationship.relationship === 'contradicting' ? 'ops-tag-bad' : c.relationship.relationship === 'corroborating' ? 'ops-tag-ok' : ''}`}>{RELATION[c.relationship.relationship]}</span> {c.relationship.why}</p>}
      {contradictions.length === 0 ? <p className="ops-muted"><CheckCircle2 size={14} aria-hidden="true" /> No conflicting details.</p> : (
        <ul className="ops-list ops-list-compact">
          {contradictions.map((x) => <li key={x.statement}><span className={`ops-tag ${x.severity === 'hard' ? 'ops-tag-bad' : ''}`}>{x.severity === 'hard' ? 'Contradiction' : 'Disagreement'}</span> {x.statement}</li>)}
        </ul>
      )}
      {c.agreements.length > 0 && <p className="ops-muted">Agree: {c.agreements.join(' · ')}</p>}
      {c.dimensions?.items && c.dimensions.items.length > 0 && <DimensionStrip items={c.dimensions.items} algorithm={c.dimensions.algorithm} />}
      {answers && answers.length > 0 && (
        <div>
          <p className="ops-muted"><strong>NIRIKSHA asked the reporters:</strong> “{answers[0].question}” Their answers are information for you only; nothing changes until you decide.</p>
          <ul className="ops-list ops-list-compact">
            {answers.map((a) => <li key={a.reportId}><code>{a.reportId}</code> {a.answer ? <span className={`ops-tag ${a.answer === 'yes' ? 'ops-tag-bad' : a.answer === 'no' ? 'ops-tag-ok' : ''}`}>{ANSWER_WORD[a.answer]}</span> : <span className="ops-muted">No answer yet</span>}{a.answeredAt ? <span className="ops-muted"> · {new Date(a.answeredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span> : null}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}

const ANSWER_WORD = { yes: 'Yes, still trapped', no: 'No, nobody trapped', unsure: 'Not sure' } as const

const DIMENSION_WORD: Record<DimensionName, string> = { place: 'Place', time: 'Time', people: 'People', stage: 'Situation', needs: 'Needs', text: 'Details' }
const VERDICT_WORD: Record<Verdict, string> = { agrees: 'Agrees', compatible: 'Compatible', conflicts: 'Conflicts', unknown: 'Unknown' }
const VERDICT_TAG: Record<Verdict, string> = { agrees: 'ops-tag-ok', compatible: '', conflicts: 'ops-tag-bad', unknown: 'ops-tag-muted' }

/** How the two reports compare on each dimension, with NIRIKSHA's reason. Unknown is never agreement. */
export function DimensionStrip({ items, algorithm }: { items: DimensionVerdict[]; algorithm: string }) {
  return (
    <div className="ops-dimensions">
      <table className="ops-table ops-table-compact">
        <caption className="ops-muted">How the two reports compare <span className="ops-sr">(scorer {algorithm})</span></caption>
        <thead><tr><th scope="col">Dimension</th><th scope="col">Verdict</th><th scope="col">Why</th></tr></thead>
        <tbody>
          {items.map((d) => (
            <tr key={d.dimension}>
              <th scope="row">{DIMENSION_WORD[d.dimension] ?? d.dimension}</th>
              <td><span className={`ops-tag ${VERDICT_TAG[d.verdict] ?? ''}`}>{VERDICT_WORD[d.verdict] ?? d.verdict}</span></td>
              <td>{d.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ops-muted ops-small">Recomputed now from the two reports by {algorithm}. Information for you: nothing changes until you decide.</p>
    </div>
  )
}

const STAGE_ICON = { done: CheckCircle2, waiting: Clock3, attention: AlertTriangle, not_yet: CircleDashed } as const
const STAGE_WORD = { done: 'Done', waiting: 'Waiting for a person', attention: 'Needs attention', not_yet: 'Not yet' } as const

/** Where this incident stands in the ABHEDYA workflow, read from the records. */
export function WorkflowStrip({ incident, history }: { incident: IncidentView; history: IncidentHistory | null }) {
  const stages = workflowStages(incident, history)
  return (
    <section className="ops-workflow" aria-label="Workflow">
      <ol>
        {stages.map((s) => {
          const Icon = STAGE_ICON[s.state]
          return (
            <li key={s.key} className={`is-${s.state}`} title={`${STAGE_WORD[s.state]}: ${s.detail}`}>
              <Icon size={15} aria-hidden="true" />
              <span className="ops-workflow-label">{s.agent && <strong>{s.agent} · </strong>}{s.label}</span>
              <span className="ops-workflow-detail"><span className="ops-sr">{STAGE_WORD[s.state]}: </span>{s.detail}</span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

import { useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import { compareIncidents, inScope } from '../model'
import { Age, Filter, IncidentLink, Panel, PriorityTag, SimTag, StatusTag } from '../ui'

type PriorityFilter = 'all' | 'critical' | 'high' | 'medium' | 'low' | 'unassessed'
type StateFilter = 'open' | 'unverified' | 'all'

export default function TatparPage() {
  const { incidents, scope, run, busy, loadedAt, errors, snapshot } = useOps()
  const [priority, setPriority] = useState<PriorityFilter>('all')
  const [state, setState] = useState<StateFilter>('open')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)

  const rows = incidents
    .filter((i) => inScope(i.simulated, scope))
    .filter((i) => state === 'all' || (state === 'open' ? i.open : i.open && i.primary?.report?.verificationStatus === 'unverified'))
    .filter((i) => priority === 'all' || (priority === 'unassessed' ? !i.priority : i.priority === priority))
    .filter((i) => !query.trim() || `${i.id} ${i.primary?.report?.summary ?? ''} ${i.location?.locality ?? ''} ${i.members.map((m) => m.membership.report_id).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()))
    .sort(compareIncidents)
  const assessEvents = (snapshot.events ?? []).filter((e) => e.event_type === 'incident.assessed')

  return (
    <div className="ops-page" data-agent="TATPAR">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">TATPAR · तत्पर</p>
          <h1>Assessment</h1>
          <p>Every report has its own recorded assessment (score and confidence; * marks values calculated now because no recorded assessment is visible). An incident's priority is its highest member priority unless a person set it. Re-assessment runs only when you ask for it.</p>
        </div>
      </header>
      <Panel title="Prioritised incident queue" subtitle={`${rows.length} incident${rows.length === 1 ? '' : 's'}`} loading={loadedAt === null} error={errors.incidents ?? errors.reports ?? null} empty={rows.length === 0} emptyText="No incidents match these filters."
        actions={<>
          <input className="ops-search" type="search" placeholder="Search id, place, summary" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search incidents" />
          <Filter label="State" value={state} onChange={setState} options={[['open', 'Open'], ['unverified', 'Awaiting verification'], ['all', 'All']]} />
          <Filter label="Priority" value={priority} onChange={setPriority} options={[['all', 'All'], ['critical', 'Critical'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['unassessed', 'Unassessed']]} />
        </>}>
        <table className="ops-table ops-table-rows">
          <thead><tr><th>Incident</th><th>Priority</th><th>Primary report</th><th>Score</th><th>Confidence</th><th>Verification</th><th>Response</th><th>Assessed</th><th /></tr></thead>
          <tbody>
            {rows.map((i) => {
              const analysis = i.primary?.analysis
              const live = i.primary?.report?.analysis
              const isOpen = expanded === i.id
              return [
                <tr key={i.id}>
                  <td><IncidentLink id={i.id} /> <SimTag simulated={i.simulated} />{i.members.length > 1 && <span className="ops-muted"> · {i.members.length} reports</span>}</td>
                  <td><PriorityTag priority={i.priority} /></td>
                  <td><span className="ops-clip" title={i.primary?.report?.summary}>{i.primary?.report?.summary ?? '—'}</span><br /><span className="ops-muted">{i.location?.locality}</span></td>
                  <td>{analysis?.score ?? (live ? <span className="ops-muted" title="Calculated now; no recorded assessment">{live.score}*</span> : '—')}</td>
                  <td>{analysis ? Number(analysis.confidence).toFixed(2) : live ? <span className="ops-muted" title="Calculated now; no recorded assessment">{Number(live.confidence).toFixed(2)}*</span> : '—'}</td>
                  <td>{i.primary?.report ? <StatusTag status={i.primary.report.verificationStatus} /> : '—'}</td>
                  <td>{i.activeOrder ? `${i.activeOrder.unit_name}` : <span className="ops-muted">none</span>}</td>
                  <td>{analysis ? <Age at={analysis.assessed_at} /> : <span className="ops-muted">not assessed</span>}</td>
                  <td className="ops-nowrap">
                    <button type="button" className="ops-btn ops-btn-ghost" onClick={() => setExpanded(isOpen ? null : i.id)} aria-expanded={isOpen}>{isOpen ? 'Hide' : 'Factors'}</button>
                    {i.primary && <button type="button" className="ops-btn ops-btn-neutral" disabled={busy !== null} onClick={() => void run('reassess', () => ops.reassess(i.primary!.membership.report_id))}>Re-assess</button>}
                  </td>
                </tr>,
                isOpen && (
                  <tr key={`${i.id}-detail`} className="ops-detail-row">
                    <td colSpan={9}>
                      {!live ? <p className="ops-muted">No factor breakdown available.</p> : (
                        <ul className="ops-factors ops-factors-inline">
                          {live.factors.map((f) => <li key={f.key}><span className="ops-points">+{f.points}</span> <strong>{f.label}</strong> <span className="ops-muted">{f.explanation}</span></li>)}
                          {(live.unknownFactors ?? []).map((f) => <li key={f.key} className="ops-muted">? {f.label} (unknown, lowers confidence)</li>)}
                        </ul>
                      )}
                      <p className="ops-muted">
                        History: {assessEvents.filter((e) => i.members.some((m) => m.membership.report_id === e.aggregate_id)).slice(0, 6)
                          .map((e) => `${e.aggregate_id} ${String(e.payload?.priority ?? '')} ${new Date(e.created_at).toLocaleString()}`).join(' · ') || 'no assessment events'}
                      </p>
                      {i.primary?.report?.priorityOverride && <p className="ops-muted">Report override: {i.primary.report.priorityOverride.priority} by {i.primary.report.priorityOverride.by} — {i.primary.report.priorityOverride.reason}</p>}
                    </td>
                  </tr>
                ),
              ]
            })}
          </tbody>
        </table>
      </Panel>
    </div>
  )
}

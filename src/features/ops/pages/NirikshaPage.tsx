import { useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import { dismissalLabel, inScope, latestRiskByDistrict } from '../model'
import { CandidateComparison } from './IncidentAnalysis'
import { QuietAreasPanel } from './QuietAreas'
import { OfficerDecisionsPanel } from './OfficerDecisions'
import { Age, DismissReportAction, Empty, Filter, IncidentLink, Panel, PriorityTag, ReasonAction, SimTag, useSection } from '../ui'

const reasons = (value: unknown) => (Array.isArray(value) ? value.map(String).join(' · ') : '')

export default function NirikshaPage() {
  const { incidents, snapshot, scope, run, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const [cause, setCause] = useState<'all' | 'new' | 'linked' | 'merged' | 'unlinked_new'>('all')
  const simIncident = new Map(incidents.map((i) => [i.id, i.simulated]))
  const reports = new Map((snapshot.reports ?? []).map((r) => [r.id, r]))

  // Already filtered by dataset mode on the server (public.ops_reports_without_incident).
  const loose = snapshot.loose ?? []
  const dismissed = (snapshot.dismissals ?? []).slice(0, 10)
  const pendingMatches = (snapshot.candidates ?? []).filter((c) => c.decision === 'pending' && inScope(simIncident.get(c.incident_id) ?? false, scope))
  // Reviews ask the officer to decide; "possibly related" pairs are folded away so a busy hour does
  // not bury the real decisions.
  const queue = pendingMatches.filter((c) => c.band === 'review')
  const related = pendingMatches.filter((c) => c.band !== 'review')
  const matchCard = (c: (typeof pendingMatches)[number]) => {
            const report = reports.get(c.report_id)
            const target = incidents.find((i) => i.id === c.incident_id)
            return (
              <article key={c.id} className="ops-card">
                <header className="ops-row">
                  <code>{c.report_id}</code> <span className="ops-muted">may be the same as</span> <IncidentLink id={c.incident_id} />
                  <span className="ops-tag">{c.band.replace('_', ' ')}</span>
                  {c.score !== null && <span className="ops-muted">score {Number(c.score).toFixed(2)}</span>}
                  <SimTag simulated={simIncident.get(c.incident_id) ?? false} />
                  <span className="ops-muted"><Age at={c.created_at} /></span>
                </header>
                <div className="ops-compare">
                  <div><p className="ops-muted">New report</p><p>{report?.summary ?? '—'}</p><p className="ops-muted">{report?.location.locality} · {report?.category}</p></div>
                  <div><p className="ops-muted">Incident primary</p><p>{target?.primary?.report?.summary ?? '—'}</p><p className="ops-muted">{target?.location?.locality} · {target?.primary?.report?.category}</p></div>
                </div>
                <p className="ops-muted">Evidence: {reasons(c.reasons)}</p>
                <div className="ops-card-actions">
                  <CandidateComparison candidateId={c.id} />
                  <ReasonAction label="Same incident: merge" placeholder="Why are these the same incident? (recorded)" onSubmit={(note) => run('confirm', () => ops.confirmMatch(c.id, note))} />
                  <ReasonAction label="Different incidents" tone="neutral" placeholder="Why are these different? (recorded)" onSubmit={(note) => run('reject', () => ops.rejectMatch(c.id, note))} />
                </div>
              </article>
            )
  }
  const consolidated = incidents.filter((i) => i.members.length > 1 && inScope(i.simulated, scope))
  const recent = (snapshot.memberships ?? [])
    .filter((m) => m.cause !== 'backfill' && inScope(simIncident.get(m.incident_id) ?? false, scope) && (cause === 'all' || m.cause === cause))
    .sort((a, b) => b.linked_at.localeCompare(a.linked_at))
    .slice(0, 30)
  const observations = useSection('observations')
  const risks = useSection('risks')
  const obs = (observations.data ?? []).filter((o) => inScope(!!o.simulation_run_id, scope)).slice(0, 15)
  const districtRisk = latestRiskByDistrict((risks.data ?? []).filter((r) => inScope(!!r.simulation_run_id, scope)))

  return (
    <div className="ops-page" data-agent="NIRIKSHA">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">NIRIKSHA · निरीक्षा</p>
          <h1>Incident intelligence</h1>
          <p>NIRIKSHA groups citizen reports into incidents. It links a report on its own only when the evidence is strong and unambiguous; anything weaker becomes a review below. It also records weather and field observations.</p>
        </div>
      </header>

      <div id="quiet"><QuietAreasPanel /></div>

      <Panel title="Match reviews" subtitle="Possible duplicates waiting for a person. Merging moves the report into the other incident; nothing is deleted." loading={loading} error={errors.candidates ?? null} empty={pendingMatches.length === 0} emptyText="No match reviews are waiting.">
        <div className="ops-stack">
          {queue.length === 0 && <p className="ops-muted">No match reviews are waiting.</p>}
          {queue.map(matchCard)}
        </div>
        {related.length > 0 && (
          <details className="ops-details">
            <summary>{related.length} possibly related, no decision needed</summary>
            <p className="ops-muted">Weaker matches: a different problem type close by, or different names more than a kilometre apart. Shown in case you know otherwise; you can still merge one.</p>
            <div className="ops-stack">{related.map(matchCard)}</div>
          </details>
        )}
      </Panel>

      <div id="decisions"><OfficerDecisionsPanel /></div>

      <Panel title="Reports in no incident" subtitle="Open citizen reports NIRIKSHA has not placed in an incident yet. An administrator can dismiss one that needs no response; nothing is deleted." loading={loading} error={errors.loose ?? null}>
        {loose.length === 0 && <Empty>Every open report is in an incident.</Empty>}
        <div className="ops-stack">
          {loose.map((r) => (
            <article key={r.id} className="ops-card">
              <header className="ops-row">
                <code>{r.id}</code>
                <PriorityTag priority={r.urgency} />
                <span className="ops-tag">{r.status.replace(/_/g, ' ')}</span>
                {r.unverifiedIdentity && <span className="ops-tag">Public report · identity unverified</span>}
                {r.dataset !== 'live' && <span className="ops-tag">{r.dataset === 'simulation' ? 'Simulated' : 'Test fixture'}</span>}
                <span className="ops-muted"><Age at={r.createdAt} /></span>
              </header>
              <p>{r.summary}</p>
              <p className="ops-muted">{r.category.replace(/_/g, ' ')} · {[r.locality, r.district].filter(Boolean).join(', ') || 'no location'}</p>
              <div className="ops-card-actions"><DismissReportAction reportId={r.id} /></div>
            </article>
          ))}
        </div>
        {dismissed.length > 0 && (
          <>
            <h3 className="ops-h3">Recently dismissed</h3>
            <ul className="ops-list ops-list-compact">
              {dismissed.map((d) => (
                <li key={d.report_id}>
                  <code>{d.report_id}</code> · {dismissalLabel(d.category)} by {d.dismissed_by_label} <Age at={d.dismissed_at} />: {d.reason}
                  {d.incident_closed && d.incident_id && <> · closed <IncidentLink id={d.incident_id} /></>}
                  {d.cancelled_action_ids.length > 0 && ` · ${d.cancelled_action_ids.length} proposal${d.cancelled_action_ids.length === 1 ? '' : 's'} cancelled`}
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>

      <div className="ops-grid ops-grid-2">
        <Panel title="Consolidated incidents" subtitle="Incidents with more than one report" loading={loading} error={errors.incidents ?? null} empty={consolidated.length === 0} emptyText="No incident has more than one report yet.">
          <ul className="ops-list">
            {consolidated.map((i) => (
              <li key={i.id}>
                <div className="ops-row"><IncidentLink id={i.id} /> <PriorityTag priority={i.priority} /> <SimTag simulated={i.simulated} /> <span className="ops-muted">{i.members.length} reports</span></div>
                <p>{i.primary?.report?.summary}</p>
                <p className="ops-muted">{i.members.map((m) => m.membership.report_id).join(', ')}</p>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="Consolidation decisions" subtitle="How recent reports were placed (existing reports from before consolidation are not listed)" loading={loading} error={errors.memberships ?? null}
          actions={<Filter label="Cause" value={cause} onChange={setCause} options={[['all', 'All'], ['new', 'New incident'], ['linked', 'Linked'], ['merged', 'Merged by a person'], ['unlinked_new', 'Unlinked']]} />}
          empty={recent.length === 0} emptyText="No consolidation decisions yet.">
          <ul className="ops-list ops-list-compact">
            {recent.map((m) => (
              <li key={m.id}>
                <code>{m.report_id}</code> → <IncidentLink id={m.incident_id} /> · <strong>{m.cause.replace(/_/g, ' ')}</strong>{m.score !== null && ` (${Number(m.score).toFixed(2)})`} by {m.linked_by_label} <Age at={m.linked_at} />
                {m.ended_at && <span className="ops-muted"> · later ended ({m.end_reason})</span>}
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <div className="ops-grid ops-grid-2">
        <Panel title="District risk" subtitle="Latest NIRIKSHA risk assessment per district" loading={risks.loading} error={risks.error} empty={districtRisk.length === 0} emptyText="No risk assessments recorded.">
          <table className="ops-table">
            <thead><tr><th>District</th><th>Level</th><th>Score</th><th>Reasons</th><th>When</th></tr></thead>
            <tbody>
              {districtRisk.map((r) => (
                <tr key={r.id}><td>{r.district} {r.simulation_run_id && <SimTag simulated />}</td><td><span className={`ops-tag ops-risk-${r.level}`}>{r.level}</span></td><td>{r.score}</td><td>{reasons(r.reasons)}</td><td><Age at={r.assessed_at} /></td></tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="Weather and field observations" subtitle="Most recent first" loading={observations.loading} error={observations.error} empty={obs.length === 0} emptyText="No observations recorded.">
          <table className="ops-table">
            <thead><tr><th>Source</th><th>District</th><th>Readings</th><th>Observed</th></tr></thead>
            <tbody>
              {obs.map((o) => (
                <tr key={o.id}>
                  <td>{o.source} {o.simulation_run_id && <SimTag simulated />}</td>
                  <td>{o.district}</td>
                  <td className="ops-mono">{Object.entries(o.metrics).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · ')}</td>
                  <td><Age at={o.observed_at} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      </div>
    </div>
  )
}

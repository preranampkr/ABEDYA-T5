import { useState } from 'react'
import { useOps } from '../OpsContext'
import { incidentOfReport, inScope, messageDelivery } from '../model'
import { ActionStatusTag, Age, Filter, IncidentLink, Notice, Panel, SimTag } from '../ui'

type Audience = 'all' | 'citizen' | 'public'

export default function SandeshPage() {
  const { snapshot, scope, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const [audience, setAudience] = useState<Audience>('all')
  const [query, setQuery] = useState('')
  const incidentOf = incidentOfReport(snapshot)

  const messages = (snapshot.messages ?? [])
    .filter((m) => inScope(!!m.simulation_run_id, scope))
    .filter((m) => audience === 'all' || m.audience === audience)
    .filter((m) => !query.trim() || `${m.body} ${m.report_id ?? ''} ${m.district ?? ''} ${m.incident_id ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  const alerts = (snapshot.messages ?? []).filter((m) => m.audience === 'public' && inScope(!!m.simulation_run_id, scope))
  const sandeshActions = (snapshot.actions ?? []).filter((a) => a.agent === 'SANDESH' && inScope(a.simulated, scope))
  const notSent = sandeshActions.filter((a) => a.status !== 'executed')

  return (
    <div className="ops-page" data-agent="SANDESH">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">SANDESH · संदेश</p>
          <h1>Messages and audit log</h1>
          <p>SANDESH drafts citizen updates and public advisories from verified facts and records each one once. It is an audit log: nothing on this page has been delivered to anyone.</p>
        </div>
      </header>
      <Notice tone="warn"><strong>In-app only.</strong> An approved citizen update appears in that citizen's notifications in the ABHEDYA app; each row below says whether it did and whether it has been read. Nothing is sent by SMS, email or push, and public advisories are only recorded. Warn people who need to know now by radio, phone or in person.</Notice>

      <div className="ops-grid ops-grid-2">
        <Panel title="Advisory drafts" subtitle="Public advisories by district: recorded, not delivered" loading={loading} error={errors.messages ?? null} empty={alerts.length === 0} emptyText="No advisory has been recorded.">
          <ul className="ops-list">
            {alerts.slice(0, 10).map((m) => (
              <li key={m.id}><div className="ops-row"><strong>{m.district}</strong> <span className="ops-tag">Recorded · not delivered</span> <SimTag simulated={!!m.simulation_run_id} /> <Age at={m.published_at} /></div><p>{m.body}</p></li>
            ))}
          </ul>
        </Panel>
        <Panel title="Drafts not recorded" subtitle="SANDESH proposals that were not recorded: failed, escalated, shadow-only or rejected" loading={loading} error={errors.actions ?? null} empty={notSent.length === 0} emptyText="Every SANDESH proposal was recorded.">
          <ul className="ops-list ops-list-compact">
            {notSent.slice(0, 30).map((a) => (
              <li key={a.id}>
                <code>{a.action_type}</code> → <code>{a.target_id}</code> <ActionStatusTag status={a.status} /> <SimTag simulated={a.simulated} /> <Age at={a.created_at} />
                {a.error && <p className="ops-state-error">{a.error.message ?? a.error.code}</p>}
              </li>
            ))}
          </ul>
          <p className="ops-muted">Failed drafts are retried by the agent runtime within its retry limits. There is no manual resend, and no one can write an arbitrary citizen message from here.</p>
        </Panel>
      </div>

      <Panel title="Message history" subtitle={`${messages.length} message${messages.length === 1 ? '' : 's'}`} loading={loading} error={errors.messages ?? null} empty={messages.length === 0} emptyText="No messages match these filters."
        actions={<>
          <input className="ops-search" type="search" placeholder="Search text, report, district" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search messages" />
          <Filter label="Audience" value={audience} onChange={setAudience} options={[['all', 'All'], ['citizen', 'Citizens'], ['public', 'Public']]} />
        </>}>
        <table className="ops-table">
          <thead><tr><th>Recorded</th><th>Audience</th><th>Incident / report</th><th>Message</th><th>Composed</th><th>Status</th></tr></thead>
          <tbody>
            {messages.map((m) => {
              const incident = m.incident_id ?? (m.report_id ? incidentOf.get(m.report_id) : undefined)
              return (
                <tr key={m.id}>
                  <td><Age at={m.published_at} /></td>
                  <td>{m.audience} <SimTag simulated={!!m.simulation_run_id} /></td>
                  <td>{incident ? <IncidentLink id={incident} /> : '—'}{m.report_id && <><br /><span className="ops-muted">to {m.report_id}</span></>}{m.district && <span className="ops-muted">{m.district}</span>}</td>
                  <td>{m.body}</td>
                  <td>{m.composed_by === 'llm' ? 'LLM from verified facts' : 'Template'}</td>
                  <td>{(() => { const d = messageDelivery(m, snapshot.notified); return <span className={`ops-tag ${d.tone === 'ok' ? 'ops-tag-ok' : ''}`}>{d.label}</span> })()}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Panel>
    </div>
  )
}

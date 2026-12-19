import { Link } from 'react-router-dom'
import { useOps } from '../OpsContext'
import OpsMap from '../OpsMap'
import {
  compareIncidents, incidentOfReport, inScope, isActiveOrder, isPendingDecision, latestRiskByDistrict, reportSimulation, summariseAgents,
} from '../model'
import { Age, DecisionCard, IncidentLink, Kpi, Panel, PriorityTag, SimTag, StatusTag, useSection } from '../ui'

export default function CommandCentre() {
  const { incidents, snapshot, scope, now, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const visible = incidents.filter((i) => inScope(i.simulated, scope))
  const open = visible.filter((i) => i.open).sort(compareIncidents)
  const urgent = open.filter((i) => i.priority === 'critical' || i.priority === 'high')
  const unverified = open.filter((i) => i.primary?.report?.verificationStatus === 'unverified')
  const units = (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope))
  const available = units.filter((u) => u.status === 'available')
  const activeOrders = visible.flatMap((i) => i.orders).filter(isActiveOrder)
  const decisions = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(a.simulated, scope))
  const deadTasks = (snapshot.tasks ?? []).filter((t) => t.status === 'dead' && inScope(!!t.simulation_run_id, scope)).length
  const failedActions = (snapshot.actions ?? []).filter((a) => a.status === 'failed' && inScope(a.simulated, scope)).length

  const sim = reportSimulation(snapshot)
  const incidentOf = incidentOfReport(snapshot)
  const incoming = (snapshot.reports ?? [])
    .filter((r) => inScope(sim.get(r.id) ?? false, scope))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 8)

  const risks = useSection('risks')
  const districtRisk = latestRiskByDistrict((risks.data ?? []).filter((r) => inScope(!!r.simulation_run_id, scope))).slice(0, 6)
  const agents = summariseAgents(snapshot, now)

  return (
    <div className="ops-page">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Command Centre</p>
          <h1>Situation overview</h1>
          <p>Consolidated incidents, response resources and the four agents in one view. Every figure comes from the live backend.</p>
        </div>
      </header>

      <div className="ops-kpis">
        <Kpi label="Open incidents" value={loading ? '…' : open.length} to="/ops/tatpar" hint={`${visible.length} total`} />
        <Kpi label="Critical or high" value={loading ? '…' : urgent.length} tone={urgent.length ? 'bad' : 'good'} to="/ops/tatpar" />
        <Kpi label="Awaiting verification" value={loading ? '…' : unverified.length} tone={unverified.length ? 'warn' : 'good'} to="/ops/tatpar" />
        <Kpi label="Active dispatches" value={loading ? '…' : activeOrders.length} to="/ops/raksha" />
        <Kpi label="Units available" value={loading ? '…' : `${available.length}/${units.length}`} tone={available.length ? 'good' : 'bad'} to="/ops/raksha" />
        <Kpi label="Decisions waiting" value={loading ? '…' : decisions.length} tone={decisions.length ? 'warn' : 'good'} to="/ops/orchestrator" />
        <Kpi label="Failed work" value={loading ? '…' : deadTasks + failedActions} tone={deadTasks + failedActions ? 'bad' : 'good'} to="/ops/orchestrator" hint={`${deadTasks} dead tasks · ${failedActions} failed actions`} />
      </div>

      <div className="ops-grid ops-grid-map">
        <Panel title="Situation map" subtitle="Open incidents by priority, sized by number of reports; response units by status. Select an incident to open it." loading={loading} error={errors.incidents ? `Incidents could not be loaded: ${errors.incidents}` : null}>
          <OpsMap incidents={open} units={units} height={420} />
        </Panel>

        <Panel title="Critical and high incidents" subtitle="Highest priority first" loading={loading} error={errors.incidents ?? null} empty={urgent.length === 0} emptyText="No open critical or high-priority incidents.">
          <ul className="ops-list">
            {urgent.slice(0, 10).map((i) => (
              <li key={i.id}>
                <div className="ops-row">
                  <IncidentLink id={i.id} />
                  <PriorityTag priority={i.priority} />
                  <SimTag simulated={i.simulated} />
                  {i.pendingDecisions.length > 0 && <span className="ops-tag ops-phase-needs_decision">{i.pendingDecisions.length} decision{i.pendingDecisions.length > 1 ? 's' : ''}</span>}
                </div>
                <p>{i.primary?.report?.summary ?? 'Primary report unavailable'}</p>
                <p className="ops-muted">
                  {i.location?.locality ?? 'Location unknown'} · {i.members.length} report{i.members.length > 1 ? 's' : ''} ·{' '}
                  {i.activeOrder ? `${i.activeOrder.unit_name} (${i.activeOrder.status.replace(/_/g, ' ')})` : 'no unit assigned'} · <Age at={i.lastActivityAt} />
                </p>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <div className="ops-grid ops-grid-3">
        <Panel title="Incoming reports" subtitle="Newest citizen reports and where NIRIKSHA placed them" loading={loading} error={errors.reports ?? null} empty={incoming.length === 0} emptyText="No reports yet." actions={<Link className="ops-link" to="/ops/niriksha">NIRIKSHA →</Link>}>
          <ul className="ops-list">
            {incoming.map((r) => {
              const incident = incidentOf.get(r.id)
              return (
                <li key={r.id}>
                  <div className="ops-row">
                    <code>{r.id}</code>
                    <PriorityTag priority={r.analysis?.priority ?? r.urgency} />
                    <SimTag simulated={sim.get(r.id) ?? false} />
                    <StatusTag status={r.verificationStatus} />
                  </div>
                  <p>{r.summary}</p>
                  <p className="ops-muted">
                    {r.location.locality ?? 'Unknown locality'} · <Age at={r.createdAt} /> ·{' '}
                    {incident ? <>in <IncidentLink id={incident} /></> : 'not yet consolidated'}
                  </p>
                </li>
              )
            })}
          </ul>
        </Panel>

        <Panel title="Weather and environmental risk" subtitle="Latest NIRIKSHA risk assessment per district" loading={risks.loading} error={risks.error} empty={districtRisk.length === 0} emptyText="No environmental observations have been recorded.">
          <ul className="ops-list">
            {districtRisk.map((r) => (
              <li key={r.id}>
                <div className="ops-row">
                  <strong>{r.district}</strong>
                  <span className={`ops-tag ops-risk-${r.level}`}>{r.level.toUpperCase()} · {r.score}</span>
                  <SimTag simulated={!!r.simulation_run_id} />
                </div>
                <p className="ops-muted">{Array.isArray(r.reasons) ? (r.reasons as unknown[]).map(String).slice(0, 2).join(' · ') : ''}</p>
                <p className="ops-muted">Assessed <Age at={r.assessed_at} /></p>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="Response units" subtitle="By agency" loading={loading} error={errors.units ?? null} empty={units.length === 0} emptyText="No response units registered." actions={<Link className="ops-link" to="/ops/raksha">RAKSHA →</Link>}>
          <table className="ops-table">
            <thead><tr><th>Agency</th><th>Available</th><th>Deployed</th><th>Other</th></tr></thead>
            <tbody>
              {[...new Set(units.map((u) => u.agency))].sort().map((agency) => {
                const list = units.filter((u) => u.agency === agency)
                const avail = list.filter((u) => u.status === 'available').length
                const deployed = list.filter((u) => u.status === 'deployed').length
                return <tr key={agency}><td>{agency}</td><td>{avail}</td><td>{deployed}</td><td>{list.length - avail - deployed}</td></tr>
              })}
            </tbody>
          </table>
        </Panel>
      </div>

      <div className="ops-grid ops-grid-2">
        <Panel title="Pending decisions" subtitle="Agent proposals a person must approve or reject. Nothing here has been executed." loading={loading} error={errors.actions ?? null} empty={decisions.length === 0} emptyText="No decisions are waiting." actions={<Link className="ops-link" to="/ops/orchestrator">All decisions →</Link>}>
          <div className="ops-stack">
            {decisions.slice(0, 4).map((a) => <DecisionCard key={a.id} action={a} incidentId={incidentOf.get(a.target_id) ?? (a.target_id.startsWith('INC-') ? a.target_id : null)} />)}
          </div>
        </Panel>

        <Panel title="Agent activity" subtitle="Worker heartbeat, queue and the latest action of each agent" loading={loading} error={errors.agents ?? null}>
          <div className="ops-agents">
            {agents.map((a) => (
              <article key={a.agent} className="ops-agent">
                <header>
                  <strong>{a.agent}</strong> <span className="ops-muted">{a.nativeName}</span>
                  <span className={`ops-tag ${a.enabled ? 'ops-tag-real' : 'ops-phase-failed'}`}>{a.enabled ? 'enabled' : 'disabled'}</span>
                </header>
                <p className={`ops-beat ops-beat-${a.heartbeat}`}>Worker {a.heartbeat === 'live' ? 'running' : a.heartbeat === 'stale' ? 'not running' : 'never started'} · heartbeat <Age at={a.lastHeartbeatAt} /></p>
                <p className="ops-muted">Queue: {a.pending} pending · {a.running} running · {a.dead} dead</p>
                <p className="ops-muted">{a.lastAction ? <>Last: <code>{a.lastAction.action_type}</code> — {a.lastAction.status.replace(/_/g, ' ')} <Age at={a.lastAction.created_at} /></> : 'No actions yet'}</p>
              </article>
            ))}
          </div>
        </Panel>
      </div>
    </div>
  )
}

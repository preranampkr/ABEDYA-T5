import { useState } from 'react'
import { useOps } from '../OpsContext'
import { inScope, isActiveOrder, isPendingDecision } from '../model'
import { ActionStatusTag, Age, DecisionCard, Filter, IncidentLink, Kpi, Panel, PriorityTag, SimTag, StatusTag } from '../ui'

type UnitFilter = 'all' | 'available' | 'deployed' | 'other'
type OrderFilter = 'active' | 'resolved' | 'reassigned' | 'all'

export default function RakshaPage() {
  const { snapshot, incidents, scope, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const [unitFilter, setUnitFilter] = useState<UnitFilter>('all')
  const [orderFilter, setOrderFilter] = useState<OrderFilter>('active')

  const orderIncident = new Map((snapshot.links ?? []).map((l) => [l.order_id, l.incident_id]))
  const incidentById = new Map(incidents.map((i) => [i.id, i]))
  const units = (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope))
  const shownUnits = units.filter((u) => unitFilter === 'all' || (unitFilter === 'other' ? !['available', 'deployed'].includes(u.status) : u.status === unitFilter))
  const orders = (snapshot.orders ?? []).filter((o) => {
    const incident = incidentById.get(orderIncident.get(o.id) ?? '')
    return inScope(incident?.simulated ?? false, scope)
  })
  const shownOrders = orders.filter((o) => orderFilter === 'all' || (orderFilter === 'active' ? isActiveOrder(o) : o.status === orderFilter))
  const raksha = (snapshot.actions ?? []).filter((a) => a.agent === 'RAKSHA' && inScope(a.simulated, scope))
  const decisions = raksha.filter(isPendingDecision)
  const waiting = incidents.filter((i) => inScope(i.simulated, scope) && i.open && !i.activeOrder && i.primary?.report?.verificationStatus === 'verified')
  const unitById = new Map((snapshot.units ?? []).map((u) => [u.id, u]))

  return (
    <div className="ops-page" data-agent="RAKSHA">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">RAKSHA · रक्षा</p>
          <h1>Resource allocation</h1>
          <p>Units, dispatch orders and their progress. Dispatch and reassignment run through the authorised dispatch functions, which lock the report and unit and refuse double assignment.</p>
        </div>
      </header>

      <div className="ops-kpis">
        <Kpi label="Units available" value={loading ? '…' : units.filter((u) => u.status === 'available').length} tone="good" />
        <Kpi label="Units deployed" value={loading ? '…' : units.filter((u) => u.status === 'deployed').length} />
        <Kpi label="Active orders" value={loading ? '…' : orders.filter(isActiveOrder).length} />
        <Kpi label="Verified, no unit" value={loading ? '…' : waiting.length} tone={waiting.length ? 'warn' : 'good'} hint="Open incidents with a verified primary and no active order" />
        <Kpi label="Dispatch decisions" value={loading ? '…' : decisions.length} tone={decisions.length ? 'warn' : 'good'} />
      </div>

      <Panel title="Pending dispatch approvals" subtitle="RAKSHA proposals waiting for a person. Approving runs the dispatch; nothing here has been dispatched yet." loading={loading} error={errors.actions ?? null} empty={decisions.length === 0} emptyText="No dispatch decisions are waiting.">
        <div className="ops-stack">
          {decisions.map((a) => {
            const incidentId = incidents.find((i) => i.members.some((m) => m.membership.report_id === a.target_id))?.id ?? null
            return <DecisionCard key={a.id} action={a} incidentId={incidentId} />
          })}
        </div>
      </Panel>

      {waiting.length > 0 && (
        <Panel title="Verified incidents without a unit" subtitle="Open the incident to dispatch">
          <ul className="ops-list ops-list-compact">
            {waiting.map((i) => <li key={i.id}><IncidentLink id={i.id} /> <PriorityTag priority={i.priority} /> <SimTag simulated={i.simulated} /> {i.primary?.report?.summary} <span className="ops-muted">· {i.location?.locality}</span></li>)}
          </ul>
        </Panel>
      )}

      <Panel title="Dispatch orders" subtitle="Deployment tracking: each order's current stage and latest field update" loading={loading} error={errors.orders ?? errors.links ?? null}
        actions={<Filter label="Status" value={orderFilter} onChange={setOrderFilter} options={[['active', 'Active'], ['resolved', 'Resolved'], ['reassigned', 'Reassigned'], ['all', 'All']]} />}
        empty={shownOrders.length === 0} emptyText="No orders match this filter.">
        <table className="ops-table">
          <thead><tr><th>Order</th><th>Incident</th><th>Unit</th><th>Stage</th><th>Priority</th><th>Latest field update</th><th>Dispatched</th></tr></thead>
          <tbody>
            {shownOrders.map((o) => {
              const incidentId = orderIncident.get(o.id)
              const incident = incidentId ? incidentById.get(incidentId) : undefined
              const lastLog = o.field_logs?.at(-1)
              return (
                <tr key={o.id}>
                  <td className="ops-mono">{o.id}</td>
                  <td>{incidentId ? <IncidentLink id={incidentId} /> : <span className="ops-state-error">unlinked</span>} {incident && <SimTag simulated={incident.simulated} />}<br /><span className="ops-muted">report {o.incident_id}</span></td>
                  <td>{o.unit_name}<br /><span className="ops-muted">{unitById.get(o.unit_id)?.agency}</span></td>
                  <td><StatusTag status={o.status} /></td>
                  <td><PriorityTag priority={o.priority} />{incident?.priority && incident.priority !== o.priority && <span className="ops-muted"> (incident {incident.priority})</span>}</td>
                  <td>{lastLog ? <>{lastLog.text} <span className="ops-muted">— {lastLog.by} <Age at={lastLog.at} /></span></> : <span className="ops-muted">none</span>}</td>
                  <td><Age at={o.dispatched_at} /><br /><span className="ops-muted">by {o.assigned_by}</span></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Panel>

      <div className="ops-grid ops-grid-2">
        <Panel title="Response units" loading={loading} error={errors.units ?? null}
          actions={<Filter label="Status" value={unitFilter} onChange={setUnitFilter} options={[['all', 'All'], ['available', 'Available'], ['deployed', 'Deployed'], ['other', 'Other']]} />}
          empty={shownUnits.length === 0} emptyText="No units match this filter.">
          <table className="ops-table">
            <thead><tr><th>Unit</th><th>Agency</th><th>Status</th><th>Capabilities</th><th>Assignment</th></tr></thead>
            <tbody>
              {shownUnits.map((u) => (
                <tr key={u.id}>
                  <td>{u.name} {u.simulation_run_id && <SimTag simulated />}<br /><span className="ops-muted">{u.call_sign ?? u.id} · {u.personnel_count ?? '?'} people</span></td>
                  <td>{u.agency}</td>
                  <td><StatusTag status={u.status} /></td>
                  <td>{(u.capabilities ?? []).join(', ')}</td>
                  <td>{u.assigned_incident_id ? <code>{u.assigned_incident_id}</code> : <span className="ops-muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="RAKSHA action history" subtitle="Every RAKSHA proposal and what happened to it" loading={loading} error={errors.actions ?? null} empty={raksha.length === 0} emptyText="RAKSHA has not proposed anything yet.">
          <ul className="ops-list ops-list-compact">
            {raksha.slice(0, 40).map((a) => (
              <li key={a.id}><code>{a.action_type}</code> → <code>{a.target_id}</code> <ActionStatusTag status={a.status} /> <SimTag simulated={a.simulated} /> <Age at={a.created_at} />{a.decision_reason && <span className="ops-muted"> — {a.decision_reason}</span>}</li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  )
}

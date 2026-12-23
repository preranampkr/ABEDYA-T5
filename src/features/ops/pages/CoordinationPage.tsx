import { useMemo, useState } from 'react'
import { useOps } from '../OpsContext'
import { inScope } from '../model'
import { buildCoordination, type CoverageRow, type CoverageState } from '../coordination'
import SituationMap from '../SituationMap'
import { ActionStatusTag, IncidentLink, Kpi, Notice, Panel, PriorityTag, SimTag, StatusTag } from '../ui'

const STATE_LABEL: Record<CoverageState, string> = {
  no_suitable_unit: 'No suitable unit',
  competing: 'Competing demand',
  partial: 'Partial match',
  ready: 'Unit available',
  covered: 'Unit assigned',
}
const STATE_TONE: Record<CoverageState, string> = {
  no_suitable_unit: 'ops-tag ops-tag-bad', competing: 'ops-tag ops-tag-bad', partial: 'ops-tag', ready: 'ops-tag ops-tag-ok', covered: 'ops-tag ops-tag-ok',
}

/**
 * Coordination Intelligence: resource coverage across every active incident.
 * Read-only. Built from the loaded operations data with RAKSHA's own rules; every
 * decision still happens in the incident workspace, through RAKSHA's proposals.
 */
export default function CoordinationPage() {
  const { snapshot, incidents, scope, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const scoped = useMemo(() => incidents.filter((i) => inScope(i.simulated, scope)), [incidents, scope])
  const units = useMemo(() => (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope)), [snapshot.units, scope])
  const actions = useMemo(() => (snapshot.actions ?? []).filter((a) => inScope(a.simulated, scope)), [snapshot.actions, scope])
  const picture = useMemo(() => buildCoordination(scoped, units, actions), [scoped, units, actions])
  const attentionIds = useMemo(() => new Set(picture.uncovered.map((r) => r.incidentId)), [picture])
  const active = useMemo(() => scoped.filter((i) => i.open), [scoped])
  const heldIds = useMemo(() => new Set(active.filter((i) => i.pendingDecisions.length > 0).map((i) => i.id)), [active])
  const multiPool = picture.pools.length > 1
  const covered = picture.coverage.filter((r) => r.state === 'covered')
  const dataError = errors.units ?? errors.orders ?? errors.actions ?? errors.incidents ?? null

  return (
    <div className="ops-page" data-agent="RAKSHA">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Coordination · RAKSHA</p>
          <h1>Coordination intelligence</h1>
          <p>Which active incidents have a unit, which do not and why, and where incidents compete for the same resources. Read-only:
            it uses RAKSHA's own rules and recorded recommendations, and nothing here dispatches, reassigns or preempts. Decisions stay in each incident.</p>
        </div>
      </header>

      <Notice>Unit positions are their recorded locations, not live GPS. Distances are straight-line.</Notice>

      <div className="ops-kpis">
        <Kpi label="Active incidents" value={loading ? '…' : picture.active} hint={`Critical ${picture.byPriority.critical} · High ${picture.byPriority.high} · Medium ${picture.byPriority.medium} · Low ${picture.byPriority.low} · Not assessed ${picture.byPriority.unassessed}`} />
        <Kpi label="Need attention" value={loading ? '…' : picture.uncovered.length} tone={picture.uncovered.length ? 'warn' : 'good'} hint="No suitable unit, competing demand, partial match or a RAKSHA recommendation waiting for a person" />
        <Kpi label="Units available" value={loading ? '…' : picture.units.available} tone="good" />
        <Kpi label="Units deployed" value={loading ? '…' : picture.units.deployed} />
        <Kpi label="Units unavailable" value={loading ? '…' : picture.units.unavailable} hint="Resting, under maintenance or another non-ready status" />
        <Kpi label="Resource conflicts" value={loading ? '…' : picture.conflicts.length} tone={picture.conflicts.length ? 'bad' : 'good'} />
      </div>

      <div className="ops-grid ops-grid-map">
        <Panel title="Needs attention" subtitle="Most urgent gaps first: no suitable unit, then competing demand, then partial matches. Each reason comes from RAKSHA's rules."
          loading={loading} error={dataError} empty={picture.uncovered.length === 0} emptyText="Every active incident has a unit or a full, uncontested match.">
          <ul className="ops-list">
            {picture.uncovered.map((r) => <AttentionItem key={r.incidentId} row={r} multiPool={multiPool} onFocus={() => setSelectedId(r.incidentId)} />)}
          </ul>
        </Panel>
        <Panel title="Map" subtitle="Red ringed incidents need resources. Every incident and unit marker is kept." loading={loading}>
          <div style={{ height: 460, display: 'flex' }}>
            <SituationMap incidents={active} units={units} selectedId={selectedId} heldIds={heldIds} attentionIds={attentionIds} onSelect={setSelectedId} />
          </div>
        </Panel>
      </div>

      <Panel title="Resource conflicts" subtitle="Several incidents need the same unit or capability. Shown for a person to decide; no assignment is changed."
        loading={loading} empty={picture.conflicts.length === 0} emptyText="No incidents compete for the same available resource.">
        <ul className="ops-list">
          {picture.conflicts.map((c) => (
            <li key={`${c.pool}-${c.kind}-${c.subject}`}>
              <p><span className="ops-tag ops-tag-bad">{c.kind === 'same_unit' ? 'Same unit' : 'Capability shortage'}</span> {c.statement}</p>
              {c.unit && <p className="ops-muted">{c.unit.name}: {c.unit.status} · {c.unit.capabilities.join(', ') || 'no listed capabilities'}</p>}
              <p className="ops-muted">Affected: {c.incidents.map((i, n) => <span key={i.incidentId}>{n > 0 && ', '}<IncidentLink id={i.incidentId} /> <PriorityTag priority={i.priority} /></span>)}
                {multiPool && <> · dataset {c.pool}</>}</p>
            </li>
          ))}
        </ul>
      </Panel>

      <div className="ops-grid ops-grid-2">
        <Panel title="Demand and supply by capability" subtitle="Demand counts active incidents without a unit. Supply counts available units." loading={loading}
          empty={picture.capabilities.length === 0} emptyText="No capabilities in demand or in supply.">
          <table className="ops-table">
            <thead><tr><th>Capability</th>{multiPool && <th>Dataset</th>}<th>Needed</th><th>Available</th><th>Deployed</th><th>Short</th></tr></thead>
            <tbody>
              {picture.capabilities.map((c) => (
                <tr key={`${c.pool}-${c.capability}`}>
                  <td>{c.capability}</td>{multiPool && <td className="ops-muted">{c.pool}</td>}
                  <td>{c.demand}</td><td>{c.available}</td><td>{c.deployed}</td>
                  <td>{c.shortage > 0 ? <span className="ops-tag ops-tag-bad">{c.shortage}</span> : <span className="ops-muted">0</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="Incidents with a unit" subtitle="Existing allocations, as dispatched" loading={loading} empty={covered.length === 0} emptyText="No active dispatch orders.">
          <ul className="ops-list ops-list-compact">
            {covered.map((r) => (
              <li key={r.incidentId}><IncidentLink id={r.incidentId} /> <PriorityTag priority={r.priority} /> <SimTag simulated={r.simulated} /> {r.allocation!.unitName} <StatusTag status={r.allocation!.status} />
                {r.pendingRecommendation && <> · <span className="ops-tag">{r.pendingRecommendation.label}</span> <ActionStatusTag status={r.pendingRecommendation.status} /></>}</li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  )
}

function AttentionItem({ row: r, multiPool, onFocus }: { row: CoverageRow; multiPool: boolean; onFocus: () => void }) {
  return (
    <li onMouseEnter={onFocus}>
      <p><IncidentLink id={r.incidentId} /> <PriorityTag priority={r.priority} /> <span className={STATE_TONE[r.state]}>{STATE_LABEL[r.state]}</span> <SimTag simulated={r.simulated} /> {r.summary}</p>
      <p className="ops-muted">Needs {r.required.length ? r.required.join(', ') : 'a general response'}{multiPool && <> · dataset {r.pool}</>}
        {r.bestUnit && <> · best available: {r.bestUnit.name} ({r.bestUnit.matched}/{r.required.length || r.bestUnit.matched}{r.bestUnit.distanceKm != null ? `, ${r.bestUnit.distanceKm} km straight-line` : ''})</>}
        {r.allocation && <> · assigned: {r.allocation.unitName} ({r.allocation.status})</>}</p>
      {r.reasons.length > 0 && <ul className="ops-muted">{r.reasons.map((x) => <li key={x}>{x}</li>)}</ul>}
      {r.considered.length > 0 && (
        <details><summary className="ops-muted">Every unit considered ({r.considered.length})</summary>
          <ul className="ops-muted">{r.considered.map((u) => <li key={u.id}>{u.name}: {u.reasons.join('; ') || 'suitable'}{u.distanceKm != null ? ` · ${u.distanceKm} km` : ''}</li>)}</ul>
        </details>
      )}
      {r.nextSteps.length > 0 && <><p className="ops-muted">Next steps (RAKSHA):</p><ol className="ops-muted">{r.nextSteps.map((x) => <li key={x}>{x}</li>)}</ol></>}
      {r.raksha
        ? <p className="ops-muted">RAKSHA, latest: {r.raksha.label} <ActionStatusTag status={r.raksha.status} />{r.raksha.rationale ? ` — ${r.raksha.rationale}` : ''}</p>
        : <p className="ops-muted">RAKSHA has made no proposal for this incident yet{r.verified ? '' : ' (it waits for verification)'}.</p>}
    </li>
  )
}

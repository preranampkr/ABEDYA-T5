import { useMemo, useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import SituationMap from '../SituationMap'
import { compareWhatIf, WHATIF_KIND_LABEL, whatIfRuns } from '../whatif'
import type { CoverageState } from '../coordination'
import type { WhatIfNotes } from '../model'
import { ActionStatusTag, Age, IncidentLink, Kpi, Notice, Panel, PriorityTag } from '../ui'

const STATE_LABEL: Record<CoverageState, string> = {
  no_suitable_unit: 'No suitable unit', competing: 'Competing demand', partial: 'Partial match', ready: 'Unit available', covered: 'Unit assigned',
}

/**
 * What-if simulator. An administrator copies the live picture into a simulation run with one
 * change; the real agents react to the copy when the worker runs. This page compares live now
 * with the run. Every record in a run is simulated and isolated; nothing live changes, and
 * decisions on the run's proposals are made in replay mode like any other simulation.
 */
export default function WhatIfPage() {
  const { snapshot, incidents, role, run, busy, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const runs = useMemo(() => whatIfRuns(snapshot.runs), [snapshot.runs])
  const [selected, setSelected] = useState<string | null>(null)
  const current = runs.find((r) => r.id === selected) ?? runs[0] ?? null
  const comparison = useMemo(
    () => current ? compareWhatIf(current, incidents, snapshot.units ?? [], snapshot.actions ?? [], snapshot.tasks ?? []) : null,
    [current, incidents, snapshot.units, snapshot.actions, snapshot.tasks],
  )
  const attentionIds = useMemo(() => new Set(comparison?.after.uncovered.map((r) => r.incidentId) ?? []), [comparison])

  return (
    <div className="ops-page" data-agent="ORCHESTRATOR">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Coordination · What-if</p>
          <h1>What-if simulator</h1>
          <p>Copy the live response picture into a simulation run, change one thing, and see how the agents respond.
            The copy keeps places, priorities, needs, units and assignments, but no citizen text, contacts or identity.
            Nothing live changes, and no citizen is notified.</p>
        </div>
      </header>

      <Notice tone="warn">The agents react only while the worker runs. Their proposals follow the simulated execution policies and the global cap; reassignment always waits for a person.
        Unit positions are recorded locations, not live GPS.</Notice>

      {role === 'admin'
        ? <StartForm busy={busy} onStart={(kind, params) => run('Start what-if', () => ops.startWhatIf(kind, params))} />
        : <Notice>Only administrators can start or end a what-if run. You can review existing runs here.</Notice>}

      <Panel title="What-if runs" subtitle="The 20 most recent simulation runs are loaded" loading={loading} error={errors.runs ?? null}
        empty={runs.length === 0} emptyText="No what-if runs yet.">
        <ul className="ops-list ops-list-compact">
          {runs.map((r) => (
            <li key={r.id}>
              <label><input type="radio" name="whatif-run" checked={current?.id === r.id} onChange={() => setSelected(r.id)} />{' '}
                {WHATIF_KIND_LABEL[r.notes!.whatif!.kind]} · <span className={r.status === 'running' ? 'ops-tag ops-tag-ok' : 'ops-tag'}>{r.status}</span> · started <Age at={r.started_at} />
                <span className="ops-muted"> · {r.id.slice(0, 8)}</span></label>
              {role === 'admin' && r.status === 'running' && (
                <> <button type="button" className="ops-btn ops-btn-ghost" disabled={!!busy} onClick={() => run('End what-if', () => ops.endWhatIf(r.id))}>End run</button></>
              )}
            </li>
          ))}
        </ul>
      </Panel>

      {comparison && (
        <>
          <Panel title={`${WHATIF_KIND_LABEL[comparison.notes.kind]}: what changed`}
            subtitle={`Copied ${new Date(comparison.notes.copiedAt).toLocaleString()}: ${Object.keys(comparison.notes.reports).length} incidents, ${Object.keys(comparison.notes.units).length} units, ${comparison.notes.copiedOrders} assignments. "Before" is live as it is now.`}>
            <p>{describeChange(comparison.notes)}</p>
            {comparison.waitingTasks > 0 && <Notice tone="warn">{comparison.waitingTasks} agent task(s) of this run are still waiting. If this does not go down, the worker is not running.</Notice>}
            {comparison.failedTasks > 0 && <Notice tone="warn">{comparison.failedTasks} agent task(s) of this run failed. See the Orchestrator page.</Notice>}
            <div className="ops-kpis">
              <Kpi label="Active incidents" value={`${comparison.before.active} → ${comparison.after.active}`} />
              <Kpi label="Need attention" value={`${comparison.before.uncovered.length} → ${comparison.after.uncovered.length}`}
                tone={comparison.after.uncovered.length > comparison.before.uncovered.length ? 'warn' : 'neutral'} />
              <Kpi label="Resource conflicts" value={`${comparison.before.conflicts.length} → ${comparison.after.conflicts.length}`}
                tone={comparison.after.conflicts.length > comparison.before.conflicts.length ? 'bad' : 'neutral'} />
              <Kpi label="Units available" value={`${comparison.before.units.available} → ${comparison.after.units.available}`} />
              <Kpi label="Proposals waiting for a person" value={comparison.proposals.filter((p) => p.pending).length} />
            </div>
          </Panel>

          <div className="ops-grid ops-grid-map">
            <Panel title="Incidents affected" subtitle="Coverage in the run compared with the live incident it was copied from"
              empty={comparison.changes.length === 0} emptyText={comparison.waitingTasks > 0 ? 'Waiting for the agents.' : 'No incident changed coverage.'}>
              <ul className="ops-list">
                {comparison.changes.map((c) => (
                  <li key={c.reportId}>
                    <p><IncidentLink id={c.incidentId} /> {c.injected ? <span className="ops-tag ops-tag-bad">added by the what-if</span> : <>copy of <IncidentLink id={c.liveIncidentId ?? ''} /></>}</p>
                    <p className="ops-muted">{c.before ? `${STATE_LABEL[c.before]} → ` : ''}{STATE_LABEL[c.after]}</p>
                    {c.reasons.length > 0 && <ul className="ops-muted">{c.reasons.map((x) => <li key={x}>{x}</li>)}</ul>}
                  </li>
                ))}
              </ul>
            </Panel>
            <Panel title="The run on the map" subtitle="Red ringed incidents need resources in the run">
              <div style={{ height: 420, display: 'flex' }}>
                <SituationMap incidents={comparison.runIncidents.filter((i) => i.open)} units={comparison.runUnits} selectedId={null}
                  heldIds={new Set(comparison.runIncidents.filter((i) => i.pendingDecisions.length > 0).map((i) => i.id))}
                  attentionIds={attentionIds} onSelect={() => {}} />
              </div>
            </Panel>
          </div>

          <Panel title="Agent proposals in this run" subtitle="Decide on them from each incident in replay mode, like any simulation"
            empty={comparison.proposals.length === 0} emptyText="No agent proposals yet.">
            <ul className="ops-list ops-list-compact">
              {comparison.proposals.slice(0, 60).map((a) => (
                <li key={a.id}><code>{a.agent}</code> <code>{a.action_type}</code> → <code>{a.target_id}</code> <ActionStatusTag status={a.status} /> <Age at={a.created_at} />
                  {a.rationale && <p className="ops-muted">{a.rationale}</p>}</li>
              ))}
            </ul>
          </Panel>

          {comparison.after.conflicts.length > 0 && (
            <Panel title="Resource conflicts in the run">
              <ul className="ops-list ops-list-compact">
                {comparison.after.conflicts.map((c) => (
                  <li key={`${c.kind}-${c.subject}`}>{c.statement} {c.incidents.map((i) => <span key={i.incidentId}> <IncidentLink id={i.incidentId} /> <PriorityTag priority={i.priority} /></span>)}</li>
                ))}
              </ul>
            </Panel>
          )}
        </>
      )}
    </div>
  )
}

function describeChange(notes: WhatIfNotes): string {
  const j = notes.injected
  if (notes.kind === 'new_critical_incident') {
    return `A verified critical incident (${String(j.reportId)}) was added${j.nearIncidentId ? ` about 2 km north of ${String(j.nearIncidentId)}` : ''}. RAKSHA looks for a unit from this run's copies only.`
  }
  if (notes.kind === 'unit_unavailable') {
    return j.effect === 'blocked_on_order'
      ? `The copy of ${String(j.liveUnitId)} reported itself blocked on order ${String(j.orderId)}. RAKSHA asks a person to review and recommends a replacement; the order keeps its unit until someone approves.`
      : `The copy of ${String(j.liveUnitId)} had no assignment and was withdrawn (set to rest), so it is no longer offered.`
  }
  return `A second report (${String(j.reportId)}) at the same place says nobody is trapped and nobody is injured, against the copy ${String(j.contradicts)}. NIRIKSHA compares them; a contradiction is held for a person, not merged.`
}

function StartForm({ busy, onStart }: { busy: string | null; onStart: (kind: string, params: Record<string, unknown>) => void }) {
  const { incidents, snapshot } = useOps()
  const liveOpen = incidents.filter((i) => i.open && !i.simulated)
  const liveUnits = (snapshot.units ?? []).filter((u) => !u.simulation_run_id)
  const [kind, setKind] = useState<WhatIfNotes['kind']>('new_critical_incident')
  const [incidentId, setIncidentId] = useState('')
  const [unitId, setUnitId] = useState('')
  const needsUnit = kind === 'unit_unavailable'
  const target = needsUnit ? unitId : incidentId
  const params = kind === 'new_critical_incident' ? { nearIncidentId: incidentId } : kind === 'unit_unavailable' ? { unitId } : { incidentId }

  return (
    <Panel title="Start a what-if" subtitle="Administrators. Creates a simulation run; at most three run at once.">
      <div className="ops-stack">
        <label>Change{' '}
          <select value={kind} onChange={(e) => setKind(e.target.value as WhatIfNotes['kind'])}>
            {Object.entries(WHATIF_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        {needsUnit ? (
          <label>Unit{' '}
            <select value={unitId} onChange={(e) => setUnitId(e.target.value)}>
              <option value="">Choose a live unit</option>
              {liveUnits.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.status}{u.assigned_incident_id ? ` on ${u.assigned_incident_id}` : ''})</option>)}
            </select>
          </label>
        ) : (
          <label>{kind === 'new_critical_incident' ? 'Place it near' : 'Contradict'}{' '}
            <select value={incidentId} onChange={(e) => setIncidentId(e.target.value)}>
              <option value="">Choose a live incident</option>
              {liveOpen.map((i) => <option key={i.id} value={i.id}>{i.id} · {i.priority ?? 'not assessed'} · {i.location?.locality ?? 'no place'}</option>)}
            </select>
          </label>
        )}
        <div><button type="button" className="ops-btn ops-btn-neutral" disabled={!target || !!busy} onClick={() => onStart(kind, params)}>Start what-if run</button></div>
      </div>
    </Panel>
  )
}

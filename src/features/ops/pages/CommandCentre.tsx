import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useOps } from '../OpsContext'
import { inScope, isPendingDecision, type IncidentView } from '../model'
import { deciderFrom } from '../trace'
import Chronology from '../cc/Chronology'
import OperationalHeader from '../cc/Header'
import Intel from '../cc/Intel'
import { lifecycle, registerRow, resourceBoard, triageOrder, ungroupedRows, type StageKey } from '../cc/model'
import Register from '../cc/Register'
import Resources from '../cc/Resources'
import Surface from '../cc/Surface'
import { useIncidentHistory } from './useIncidentHistory'
import { QuietAreasStrip } from './QuietAreas'
import '../cc/cc.css'

/** The selected incident's history names who decided; it loads only while an incident is selected. */
function SelectedIncident({ incident, units, stage, onStage }: { incident: IncidentView; units: ReturnType<typeof useOps>['snapshot']['units']; stage: StageKey | null; onStage: (k: StageKey | null) => void }) {
  const { history } = useIncidentHistory(incident.id)
  const decider = useMemo(() => deciderFrom(history), [history])
  const stages = useMemo(() => lifecycle(incident, units ?? [], decider), [incident, units, decider])
  return (
    <>
      <Intel incident={incident} decider={decider} />
      <Chronology incident={incident} stages={stages} active={stage} onActive={onStage} />
    </>
  )
}

/**
 * The Command Centre: one connected workspace. Selecting an incident (register, map or URL ?i=)
 * moves the map, opens the agents' view, the lifecycle and the distances of every unit.
 */
export default function CommandCentre() {
  const { incidents, snapshot, scope, mode, loadedAt, errors, now, hidden } = useOps()
  const [params, setParams] = useSearchParams()
  const selectedId = params.get('i')
  const reportId = params.get('r')
  const [unitId, setUnitId] = useState<string | null>(null)
  const [stage, setStage] = useState<StageKey | null>(null)
  const loading = loadedAt === null

  const open = useMemo(() => incidents.filter((i) => inScope(i.simulated, scope) && i.open), [incidents, scope])
  const units = useMemo(() => (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope)), [snapshot.units, scope])
  const rows = useMemo(() => open.map((i) => registerRow(i, snapshot.field, snapshot.unverified, now)).sort(triageOrder), [open, snapshot.field, snapshot.unverified, now])
  const heldIds = useMemo(() => new Set(open.filter((i) => i.pendingDecisions.length > 0 || i.candidates.some((c) => c.decision === 'pending')).map((i) => i.id)), [open])
  const selected = open.find((i) => i.id === selectedId) ?? incidents.find((i) => i.id === selectedId && inScope(i.simulated, scope)) ?? null
  const board = useMemo(() => resourceBoard(units, open, selected), [units, open, selected])
  const decisions = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(a.simulated, scope)).length

  const ungrouped = useMemo(() => ungroupedRows(snapshot.loose, snapshot.actions, mode, now), [snapshot.loose, snapshot.actions, mode, now])
  const loose = selected ? null : ungrouped.find((u) => u.report.id === reportId) ?? null

  /** One selection at a time: an incident (?i=) or a report not yet in an incident (?r=). */
  const choose = (key: 'i' | 'r', id: string | null) => {
    const next = new URLSearchParams(params)
    next.delete('i'); next.delete('r')
    if (id) next.set(key, id)
    setParams(next, { replace: true })
    setStage(null)
  }
  const select = (id: string | null) => choose('i', id)

  return (
    <div className="ops-page cx" data-decisions={decisions}>
      <OperationalHeader />
      <QuietAreasStrip />
      <div className="cx-grid">
        <Register rows={rows} ungrouped={ungrouped} selectedId={selected?.id ?? null} selectedReportId={loose?.report.id ?? null}
          onSelect={select} onSelectReport={(id) => choose('r', id)} loading={loading} error={errors.incidents} now={now} hidden={hidden.reports + hidden.units} />
        <Surface incidents={open} units={units} selected={selected} selectedUnitId={unitId} heldIds={heldIds}
          onSelect={(id) => select(id)} onSelectUnit={(id) => setUnitId((u) => (u === id ? null : id))} layoutKey={selected ? 'selected' : 'none'} />
        {selected
          ? <SelectedIncident key={selected.id} incident={selected} units={units} stage={stage} onStage={setStage} />
          : (
            <>
              <Intel incident={null} decider={() => null} loose={loose} />
              <Chronology incident={null} stages={[]} active={null} onActive={() => undefined}
                note={loose ? `${loose.report.id} is not in an incident yet. Its lifecycle starts when a person approves NIRIKSHA's grouping.` : undefined} />
            </>
          )}
        <Resources rows={board} selectedIncidentId={selected?.id ?? null} selectedUnitId={unitId} onSelectUnit={setUnitId} />
      </div>
    </div>
  )
}

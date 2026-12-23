// What-if comparison: the live coverage picture against a what-if simulation run's picture.
//
// Both sides use buildCoordination (RAKSHA's shared rules), so the comparison never disagrees
// with the Coordination screen. "Before" is live as it is now; the run copied live at
// notes.whatif.copiedAt, so live may have moved on since. Read-only.
import { buildCoordination, type CoordinationPicture, type CoverageState } from './coordination.ts'
import { actionStatus, type ActionRow, type IncidentView, type SimulationRunRow, type TaskRow, type UnitRow, type WhatIfNotes } from './model.ts'

export const WHATIF_KIND_LABEL: Record<WhatIfNotes['kind'], string> = {
  new_critical_incident: 'New critical incident',
  unit_unavailable: 'Unit becomes unavailable',
  contradicting_report: 'Contradicting report',
}

export interface WhatIfChange {
  /** Simulated report id (the copy, or the injected report). */
  reportId: string
  incidentId: string
  /** The live incident it was copied from; null for the injected record. */
  liveIncidentId: string | null
  injected: boolean
  before: CoverageState | null
  after: CoverageState
  reasons: string[]
}

export interface WhatIfComparison {
  run: SimulationRunRow
  notes: WhatIfNotes
  before: CoordinationPicture
  after: CoordinationPicture
  changes: WhatIfChange[]
  /** Agent proposals inside the run, newest first. */
  proposals: Array<ActionRow & { phaseLabel: string; pending: boolean }>
  /** Agent tasks of the run still waiting: the worker has not finished (or is not running). */
  waitingTasks: number
  failedTasks: number
  runIncidents: IncidentView[]
  runUnits: UnitRow[]
}

export const whatIfRuns = (runs: SimulationRunRow[] | null) => (runs ?? []).filter((r) => !!r.notes?.whatif)

export function compareWhatIf(
  run: SimulationRunRow,
  incidents: IncidentView[],
  units: UnitRow[],
  actions: ActionRow[],
  tasks: TaskRow[],
): WhatIfComparison | null {
  const notes = run.notes?.whatif
  if (!notes) return null
  const liveIncidents = incidents.filter((i) => !i.simulated)
  const liveUnits = units.filter((u) => !u.simulation_run_id)
  const liveActions = actions.filter((a) => !a.simulated)
  const runIncidents = incidents.filter((i) => i.row.simulation_run_id === run.id)
  const runUnits = units.filter((u) => u.simulation_run_id === run.id)
  const runActions = actions.filter((a) => a.simulation_run_id === run.id)
  const before = buildCoordination(liveIncidents, liveUnits, liveActions)
  const after = buildCoordination(runIncidents, runUnits, runActions)

  const beforeByIncident = new Map(before.coverage.map((r) => [r.incidentId, r]))
  const injectedId = typeof notes.injected.reportId === 'string' ? notes.injected.reportId : null
  const changes: WhatIfChange[] = []
  for (const r of after.coverage) {
    const reportId = r.reportId ?? ''
    const liveIncidentId = notes.incidents[reportId] ?? null
    const injected = reportId === injectedId && !liveIncidentId
    const was = liveIncidentId ? beforeByIncident.get(liveIncidentId)?.state ?? null : null
    if (injected || was !== r.state || (r.pendingRecommendation && !beforeByIncident.get(liveIncidentId ?? '')?.pendingRecommendation)) {
      changes.push({ reportId, incidentId: r.incidentId, liveIncidentId, injected, before: was, after: r.state, reasons: r.reasons })
    }
  }
  const proposals = runActions
    .slice()
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((a) => {
      const s = actionStatus(a.status)
      return { ...a, phaseLabel: s.label, pending: s.phase === 'needs_decision' }
    })
  const runTasks = tasks.filter((t) => t.simulation_run_id === run.id)
  return {
    run, notes, before, after, changes, proposals, runIncidents, runUnits,
    waitingTasks: runTasks.filter((t) => t.status === 'pending' || t.status === 'running').length,
    failedTasks: runTasks.filter((t) => t.status === 'dead').length,
  }
}

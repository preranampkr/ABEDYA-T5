import { useOps } from '../OpsContext'
import type { ResourceRow, UnitState } from './model'
import { Mark, SectionHead } from './parts'
import { clock } from './format'

const STATE: Record<UnitState, { word: string; tone: 'wait' | 'ok' | 'bad' | 'plain' | 'solid' }> = {
  proposed_here: { word: 'Proposed · awaiting approval', tone: 'wait' },
  alternative_here: { word: 'Alternative considered', tone: 'plain' },
  awaiting: { word: 'Held for a decision', tone: 'wait' },
  assigned: { word: 'Assigned', tone: 'solid' },
  available: { word: 'Available', tone: 'ok' },
  unavailable: { word: 'Unavailable', tone: 'plain' },
}

/** 05: every unit in the dataset, with what it is doing and, for the selected incident, how far it is. */
export default function Resources({ rows, selectedIncidentId, selectedUnitId, onSelectUnit }: {
  rows: ResourceRow[]
  selectedIncidentId: string | null
  selectedUnitId: string | null
  onSelectUnit: (id: string | null) => void
}) {
  const { snapshot, errors } = useOps()
  const ready = rows.filter((r) => r.state === 'available' || r.state === 'alternative_here' || r.state === 'proposed_here').length
  return (
    <section className="cx-panel cx-resources" aria-labelledby="cx-res-title">
      <SectionHead no="05" title="Resources" id="cx-res-title" aside={`${String(ready).padStart(2, '0')}/${String(rows.length).padStart(2, '0')} ready`} />
      {errors.units && (rows.length > 0
        ? <p className="cx-state is-stale" role="status">Not refreshed · showing the last units received</p>
        : <p className="cx-state is-bad">Units could not be loaded: {errors.units}</p>)}
      <ol className="cx-res-list">
        {rows.length === 0 && !errors.units && <li className="cx-state">No units in this dataset.</li>}
        {rows.map((r) => {
          const s = STATE[r.state]
          const open = r.unit.id === selectedUnitId
          const history = open ? (snapshot.orders ?? []).filter((o) => o.unit_id === r.unit.id).sort((a, b) => b.dispatched_at.localeCompare(a.dispatched_at)).slice(0, 4) : []
          return (
            <li key={r.unit.id} className={`is-${r.state} ${open ? 'is-open' : ''}`}>
              <button type="button" aria-expanded={open} onClick={() => onSelectUnit(open ? null : r.unit.id)}>
                <i className="cx-res-glyph" aria-hidden="true" />
                <span className="cx-res-name">{r.unit.name}</span>
                <span className="cx-res-caps">{(r.unit.capabilities ?? []).map((c) => <span key={c} className={r.matches.includes(c) ? 'is-match' : ''}>{c.replace(/_/g, ' ')}</span>)}</span>
                <span className="cx-res-km">{selectedIncidentId ? (r.km !== null ? `${r.km} km` : '? km') : ''}</span>
                <Mark tone={s.tone}>{s.word}{r.incidentId && r.state !== 'proposed_here' && r.state !== 'alternative_here' ? ` · ${r.incidentId}` : ''}</Mark>
              </button>
              {open && (
                <div className="cx-res-detail">
                  <p className="cx-quiet">{r.unit.agency}{r.unit.call_sign ? ` · ${r.unit.call_sign}` : ''}{r.unit.personnel_count ? ` · ${r.unit.personnel_count} personnel` : ''} · base {r.unit.base_location?.label ?? r.unit.base_location?.locality ?? 'not recorded'}</p>
                  {history.length === 0 ? <p className="cx-quiet">No dispatch orders in the loaded data.</p> : (
                    <ul className="cx-rows">{history.map((o) => <li key={o.id}><span className="cx-id">{o.id}</span><span>{o.incident_id} · {o.status.replace(/_/g, ' ')} · {clock(o.dispatched_at, false)}</span></li>)}</ul>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

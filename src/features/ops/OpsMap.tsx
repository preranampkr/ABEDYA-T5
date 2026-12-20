import 'leaflet/dist/leaflet.css'
import type { LatLngBoundsExpression } from 'leaflet'
import { useEffect, useMemo } from 'react'
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip, useMap } from 'react-leaflet'
import { useNavigate } from 'react-router-dom'
import type { IncidentView, UnitRow } from './model'

const PRIORITY_COLOUR: Record<string, string> = { critical: '#ef4444', high: '#f59e0b', medium: '#eab308', low: '#84cc16' }
const DEFAULT_CENTER: [number, number] = [13.34, 74.74]

function FitBounds({ points }: { points: Array<[number, number]> }) {
  const map = useMap()
  useEffect(() => {
    if (points.length === 0) return
    if (points.length === 1) {
      map.setView(points[0], 13)
      return
    }
    map.fitBounds(points as LatLngBoundsExpression, { padding: [28, 28], maxZoom: 13 })
    // Only refit when the set of locations changes, not on every refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, points.map((p) => p.join(',')).join('|')])
  return null
}

function unitPosition(unit: UnitRow): [number, number] | null {
  const loc = unit.current_location ?? unit.base_location
  return typeof loc?.latitude === 'number' && typeof loc?.longitude === 'number' ? [loc.latitude, loc.longitude] : null
}

/** Incidents (by priority) and response units. Records without coordinates are counted, not guessed. */
export default function OpsMap({ incidents, units = [], height = 360, selectedId }: { incidents: IncidentView[]; units?: UnitRow[]; height?: number; selectedId?: string }) {
  const navigate = useNavigate()
  const located = useMemo(() => incidents.filter((i) => typeof i.location?.latitude === 'number' && typeof i.location?.longitude === 'number'), [incidents])
  const placedUnits = useMemo(() => units.map((u) => [u, unitPosition(u)] as const).filter((x): x is readonly [UnitRow, [number, number]] => x[1] !== null), [units])
  const points = useMemo(() => [
    ...located.map((i) => [i.location!.latitude!, i.location!.longitude!] as [number, number]),
    ...placedUnits.map(([, p]) => p),
  ], [located, placedUnits])
  const unlocated = incidents.length - located.length

  return (
    <div className="ops-map" style={{ height }}>
      <MapContainer center={DEFAULT_CENTER} zoom={10} scrollWheelZoom={false} style={{ height: '100%', width: '100%' }}>
        <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
        <FitBounds points={points} />
        {placedUnits.map(([unit, position]) => (
          <CircleMarker key={unit.id} center={position} radius={5}
            pathOptions={{ color: unit.status === 'available' ? '#7bd0ff' : '#c084fc', fillOpacity: 0.85, weight: 1 }}>
            <Tooltip>{unit.name} · {unit.status}{unit.simulation_run_id ? ' · SIMULATED' : ''}</Tooltip>
          </CircleMarker>
        ))}
        {located.map((incident) => (
          <CircleMarker
            key={incident.id}
            center={[incident.location!.latitude!, incident.location!.longitude!]}
            radius={selectedId === incident.id ? 13 : 7 + Math.min(incident.members.length, 5)}
            pathOptions={{
              color: incident.simulated ? '#e5e7eb' : '#111827',
              dashArray: incident.simulated ? '3 3' : undefined,
              weight: selectedId === incident.id ? 3 : 1.5,
              fillColor: PRIORITY_COLOUR[incident.priority ?? ''] ?? '#9ca3af',
              fillOpacity: incident.open ? 0.85 : 0.35,
            }}
            eventHandlers={{ click: () => navigate(`/ops/incidents/${encodeURIComponent(incident.id)}`) }}
          >
            <Popup>
              <strong>{incident.id}</strong> · {incident.priority ?? 'unassessed'}{incident.simulated ? ' · SIMULATED' : ''}<br />
              {incident.primary?.report?.summary}<br />
              {incident.members.length} report{incident.members.length === 1 ? '' : 's'} · {incident.activeOrder ? `unit ${incident.activeOrder.unit_name}` : 'no unit assigned'}
            </Popup>
          </CircleMarker>
        ))}
      </MapContainer>
      <div className="ops-map-legend">
        <span><i style={{ background: PRIORITY_COLOUR.critical }} />Critical</span>
        <span><i style={{ background: PRIORITY_COLOUR.high }} />High</span>
        <span><i style={{ background: PRIORITY_COLOUR.medium }} />Medium</span>
        <span><i style={{ background: PRIORITY_COLOUR.low }} />Low</span>
        <span><i style={{ background: '#7bd0ff' }} />Unit available</span>
        <span><i style={{ background: '#c084fc' }} />Unit deployed</span>
        <span><i className="ops-legend-sim" />Simulated (dashed)</span>
        {unlocated > 0 && <span className="ops-muted">{unlocated} incident{unlocated === 1 ? '' : 's'} without coordinates not shown</span>}
      </div>
    </div>
  )
}

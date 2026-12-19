import 'leaflet/dist/leaflet.css'
import type { LatLngBoundsExpression } from 'leaflet'
import { Fragment, useEffect, useMemo, useRef } from 'react'
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap, ZoomControl } from 'react-leaflet'
import { isActiveOrder, type IncidentView, type UnitRow } from './model'

import { SEVERITY_COLOUR } from './identity'
const DEFAULT_CENTER: [number, number] = [13.34, 74.74]

type LatLng = [number, number]
const at = (i: IncidentView): LatLng | null =>
  typeof i.location?.latitude === 'number' && typeof i.location?.longitude === 'number' ? [i.location.latitude, i.location.longitude] : null
function unitAt(unit: UnitRow): LatLng | null {
  const loc = unit.current_location ?? unit.base_location
  return typeof loc?.latitude === 'number' && typeof loc?.longitude === 'number' ? [loc.latitude, loc.longitude] : null
}

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** Frames everything once, then follows the responder's selection. */
function Camera({ points, focus, padLeft, padRight }: { points: LatLng[]; focus: LatLng | null; padLeft: number; padRight: number }) {
  const map = useMap()
  const framed = useRef(false)
  useEffect(() => {
    if (framed.current || points.length === 0) return
    framed.current = true
    // On narrow screens the panels sit below the map, so frame the whole map.
    const narrow = map.getSize().x < 700
    map.fitBounds(points as LatLngBoundsExpression, narrow ? { padding: [24, 24], maxZoom: 12 } : { paddingTopLeft: [80, 250], paddingBottomRight: [padRight + 60, 70], maxZoom: 12 })
  }, [map, points, padRight])
  useEffect(() => {
    if (!focus) return
    const zoom = Math.max(map.getZoom(), 12)
    // Centre the incident in the open space between the side panels.
    const shift = map.getSize().x < 700 ? 0 : (padRight - padLeft) / 2
    const target = map.unproject(map.project(focus, zoom).add([shift, 0]), zoom)
    if (reducedMotion()) map.setView(target, zoom)
    else map.flyTo(target, zoom, { duration: 0.9, easeLinearity: 0.2 })
  }, [map, focus, padLeft, padRight])
  return null
}

/**
 * The geographical picture: incidents by severity, rescue teams, and a line from
 * each dispatched team to the incident it is assigned to. Records without
 * coordinates are counted, never placed at a guessed position.
 */
export default function SituationMap({ incidents, units, selectedId, onSelect, padLeft = 0, padRight = 0 }: {
  incidents: IncidentView[]
  units: UnitRow[]
  selectedId: string | null
  onSelect: (id: string) => void
  padLeft?: number
  padRight?: number
}) {
  const located = useMemo(() => incidents.map((i) => [i, at(i)] as const).filter((x): x is readonly [IncidentView, LatLng] => x[1] !== null), [incidents])
  const unitsById = useMemo(() => new Map(units.map((u) => [u.id, u])), [units])
  const placedUnits = useMemo(() => units.map((u) => [u, unitAt(u)] as const).filter((x): x is readonly [UnitRow, LatLng] => x[1] !== null), [units])
  const routes = useMemo(() => located.flatMap(([incident, to]) => {
    const order = incident.activeOrder
    const unit = order && isActiveOrder(order) ? unitsById.get(order.unit_id) : undefined
    const from = unit ? unitAt(unit) : null
    return from ? [{ id: `${incident.id}-${order!.id}`, from, to, incident }] : []
  }), [located, unitsById])
  const points = useMemo(() => [...located.map(([, p]) => p), ...placedUnits.map(([, p]) => p)], [located, placedUnits])
  const selected = located.find(([i]) => i.id === selectedId)
  const focus = selected ? selected[1] : null
  // Draw the least serious first so critical incidents sit on top.
  const order = { low: 0, medium: 1, high: 2, critical: 3 } as Record<string, number>
  const drawn = [...located].sort((a, b) => (order[a[0].priority ?? ''] ?? -1) - (order[b[0].priority ?? ''] ?? -1))

  return (
    <div className="sit-map">
      <MapContainer center={DEFAULT_CENTER} zoom={10} zoomControl={false} scrollWheelZoom={false} attributionControl style={{ height: '100%', width: '100%' }}>
        <ZoomControl position="bottomright" />
        <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
        <Camera points={points} focus={focus} padLeft={padLeft} padRight={padRight} />

        {routes.map((r) => (
          <Polyline key={r.id} positions={[r.from, r.to]} interactive={false}
            pathOptions={{ className: `sit-route ${r.incident.id === selectedId ? 'is-selected' : ''}`, color: '#7fe0b4', weight: r.incident.id === selectedId ? 2.2 : 1.2, dashArray: '2 6', opacity: r.incident.id === selectedId ? 1 : 0.28 }} />
        ))}

        {placedUnits.map(([unit, position]) => (
          <CircleMarker key={unit.id} center={position} radius={4.5}
            pathOptions={{ className: `sit-unit is-${unit.status === 'available' ? 'ready' : 'busy'}`, color: unit.status === 'available' ? '#7fe0b4' : '#cfe8dc', weight: 1.5, fillColor: '#0b1412', fillOpacity: 1 }}>
            <Tooltip direction="top" offset={[0, -6]} className="sit-tip">
              <strong>{unit.name}</strong><br />{unit.status === 'available' ? 'Ready' : unit.status.replace(/_/g, ' ')}{unit.simulation_run_id ? ' · simulated' : ''}
            </Tooltip>
          </CircleMarker>
        ))}

        {drawn.map(([incident, position]) => {
          const colour = SEVERITY_COLOUR[incident.priority ?? ''] ?? '#9aa7a0'
          const isSel = incident.id === selectedId
          const urgent = incident.open && incident.priority === 'critical'
          return (
            <Fragment key={incident.id}>
              {urgent && (
                <CircleMarker center={position} radius={16} interactive={false}
                  pathOptions={{ className: 'sit-pulse', color: colour, weight: 1.5, fillOpacity: 0, opacity: 0.6 }} />
              )}
              <CircleMarker center={position} radius={isSel ? 12 : 6 + Math.min(incident.members.length, 4) * 1.5}
                pathOptions={{
                  className: `sit-incident ${isSel ? 'is-selected' : ''} ${incident.simulated ? 'is-sim' : ''}`,
                  color: isSel ? '#ffffff' : incident.simulated ? '#f5b754' : 'rgba(6,9,8,.9)',
                  weight: isSel ? 2.5 : incident.simulated ? 1.5 : 2,
                  dashArray: incident.simulated ? '3 3' : undefined,
                  fillColor: colour, fillOpacity: incident.open ? 0.95 : 0.4,
                }}
                eventHandlers={{ click: () => onSelect(incident.id) }}>
                <Tooltip direction="top" offset={[0, -10]} className="sit-tip">
                  <strong>{incident.primary?.report?.summary ?? incident.id}</strong><br />
                  {incident.location?.locality ?? ''} · {incident.priority ?? 'not yet assessed'}{incident.simulated ? ' · simulated' : ''}
                </Tooltip>
              </CircleMarker>
            </Fragment>
          )
        })}
      </MapContainer>
    </div>
  )
}

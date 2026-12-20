import 'leaflet/dist/leaflet.css'
import L, { type LatLngBoundsExpression } from 'leaflet'
import { useEffect, useMemo, useRef } from 'react'
import { MapContainer, Marker, Polyline, TileLayer, Tooltip, useMap, ZoomControl } from 'react-leaflet'
import { SEVERITY_COLOUR } from './identity'
import { isActiveOrder, unitPosition, type IncidentView, type UnitRow } from './model'

const DEFAULT_CENTER: [number, number] = [13.4, 74.74]
type LatLng = [number, number]

const at = (i: IncidentView): LatLng | null =>
  typeof i.location?.latitude === 'number' && typeof i.location?.longitude === 'number' ? [i.location.latitude, i.location.longitude] : null

// ---------------------------------------------------------------------------
// Vector markers. Shape carries meaning, so nothing depends on colour alone:
//   critical: diamond with "!"     high: triangle     medium/low: circles
//   held for a person: dashed ring + pause badge     duplicates: report count
//   needs resources (Coordination): solid outer ring + corner ticks
//   units: square, outline = ready, filled = deployed, slashed = maintenance
//   simulated: dashed amber edge
// ---------------------------------------------------------------------------

const INK = '#06100c'

function incidentSvg(priority: string | null, opts: { held: boolean; count: number; simulated: boolean; selected: boolean; attention?: boolean }) {
  const c = SEVERITY_COLOUR[priority ?? ''] ?? '#9aa7a0'
  const stroke = opts.selected ? '#ffffff' : opts.simulated ? '#f5b754' : INK
  const dash = opts.simulated ? ' stroke-dasharray="3 2"' : ''
  const sw = opts.selected ? 2.5 : 1.75
  let shape: string
  if (priority === 'critical') {
    shape = `<path d="M16 3 L29 16 L16 29 L3 16 Z" fill="${c}" stroke="${stroke}" stroke-width="${sw}"${dash}/>` +
      `<path d="M16 10v7" stroke="${INK}" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="21.5" r="1.6" fill="${INK}"/>`
  } else if (priority === 'high') {
    shape = `<path d="M16 4 L29 27 H3 Z" fill="${c}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"${dash}/>`
  } else if (priority === 'medium') {
    shape = `<circle cx="16" cy="16" r="9" fill="${c}" stroke="${stroke}" stroke-width="${sw}"${dash}/>`
  } else {
    shape = `<circle cx="16" cy="16" r="6.5" fill="${c}" stroke="${stroke}" stroke-width="${sw}"${dash}/>`
  }
  const held = opts.held
    ? `<circle cx="16" cy="16" r="15" fill="none" stroke="#f2c55c" stroke-width="1.5" stroke-dasharray="3 3"/>` +
      `<g transform="translate(22 0)"><rect width="10" height="10" rx="3" fill="#f2c55c"/><path d="M3.6 2.6v4.8M6.4 2.6v4.8" stroke="${INK}" stroke-width="1.5"/></g>`
    : ''
  const count = opts.count > 1
    ? `<g transform="translate(0 21)"><rect width="13" height="11" rx="5.5" fill="#eaf2ed" stroke="${INK}" stroke-width="1"/>` +
      `<text x="6.5" y="8.6" text-anchor="middle" font-size="8" font-weight="700" font-family="system-ui,sans-serif" fill="${INK}">${Math.min(opts.count, 9)}</text></g>`
    : ''
  // Shape, not only colour: a solid ring with four ticks, distinct from the dashed 'held' ring.
  const attention = opts.attention
    ? `<circle cx="16" cy="16" r="14.5" fill="none" stroke="#ff6b6b" stroke-width="2"/>` +
      `<path d="M16 0v3M16 29v3M0 16h3M29 16h3" stroke="#ff6b6b" stroke-width="2"/>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">${attention}${held}${shape}${count}</svg>`
}

function unitSvg(status: string, simulated: boolean) {
  const edge = simulated ? '#f5b754' : '#9fe3c0'
  const dash = simulated ? ' stroke-dasharray="2.5 2"' : ''
  if (status === 'available') {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="${INK}" stroke="${edge}" stroke-width="2"${dash}/></svg>`
  }
  if (status === 'deployed') {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="#cfe8dc" stroke="${INK}" stroke-width="1.5"${dash}/><path d="M6 9h6M9.5 6.5 12 9l-2.5 2.5" stroke="${INK}" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="${INK}" stroke="#7b8a82" stroke-width="1.6"${dash}/><path d="M5 13 13 5" stroke="#7b8a82" stroke-width="1.6"/></svg>`
}

const iconCache = new Map<string, L.DivIcon>()
function divIcon(html: string, size: number, className: string) {
  const key = `${className}|${html}`
  let icon = iconCache.get(key)
  if (!icon) {
    icon = L.divIcon({ html, className: `sit-icon ${className}`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] })
    iconCache.set(key, icon)
  }
  return icon
}

/** Frames everything once, then follows the responder's selection. */
function Camera({ points, focus, layoutKey }: { points: LatLng[]; focus: LatLng | null; layoutKey: string }) {
  const map = useMap()
  const framed = useRef(false)
  useEffect(() => {
    if (framed.current || points.length === 0) return
    framed.current = true
    map.fitBounds(points as LatLngBoundsExpression, { padding: [36, 36], maxZoom: 12 })
  }, [map, points])
  useEffect(() => {
    if (!focus) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const zoom = Math.max(map.getZoom(), 12)
    if (reduced) map.setView(focus, zoom)
    else map.flyTo(focus, zoom, { duration: 0.6, easeLinearity: 0.3 })
  }, [map, focus])
  // The container changes size when the drawer opens or closes.
  useEffect(() => {
    const id = window.setTimeout(() => map.invalidateSize(), 240)
    return () => window.clearTimeout(id)
  }, [map, layoutKey])
  return null
}

const UNIT_STATE: Record<string, string> = { available: 'ready', deployed: 'deployed', rest: 'maintenance' }

/**
 * The geographical picture: incidents by priority shape, rescue units by state,
 * and a line from each dispatched unit to its incident. Records without
 * coordinates are counted by the caller, never placed at a guessed position.
 */
export default function SituationMap({ incidents, units, selectedId, heldIds, onSelect, layoutKey = '', attentionIds }: {
  incidents: IncidentView[]
  units: UnitRow[]
  selectedId: string | null
  heldIds: Set<string>
  onSelect: (id: string) => void
  layoutKey?: string
  /** Incidents Coordination Intelligence marks as needing resources (optional). */
  attentionIds?: Set<string>
}) {
  const located = useMemo(() => incidents.map((i) => [i, at(i)] as const).filter((x): x is readonly [IncidentView, LatLng] => x[1] !== null), [incidents])
  const unitsById = useMemo(() => new Map(units.map((u) => [u.id, u])), [units])
  const placedUnits = useMemo(() => units.map((u) => [u, unitPosition(u)] as const).filter((x): x is readonly [UnitRow, LatLng] => x[1] !== null), [units])
  const routes = useMemo(() => located.flatMap(([incident, to]) => {
    const order = incident.activeOrder
    const unit = order && isActiveOrder(order) ? unitsById.get(order.unit_id) : undefined
    const from = unit ? unitPosition(unit) : null
    return from ? [{ id: `${incident.id}-${order!.id}`, from, to, incidentId: incident.id }] : []
  }), [located, unitsById])
  const points = useMemo(() => [...located.map(([, p]) => p), ...placedUnits.map(([, p]) => p)], [located, placedUnits])
  const focus = located.find(([i]) => i.id === selectedId)?.[1] ?? null
  const rank: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 }

  return (
    <div className="sit-map">
      <MapContainer center={DEFAULT_CENTER} zoom={10} zoomControl={false} scrollWheelZoom style={{ height: '100%', width: '100%' }}>
        <ZoomControl position="topright" />
        <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
        <Camera points={points} focus={focus} layoutKey={layoutKey} />

        {routes.map((r) => (
          <Polyline key={r.id} positions={[r.from, r.to]} interactive={false}
            pathOptions={{ color: '#9fe3c0', weight: r.incidentId === selectedId ? 2.4 : 1.2, dashArray: '4 5', opacity: r.incidentId === selectedId ? 0.95 : 0.4 }} />
        ))}

        {placedUnits.map(([unit, position]) => (
          <Marker key={unit.id} position={position} icon={divIcon(unitSvg(unit.status, !!unit.simulation_run_id), 18, 'sit-unit')}
            title={`${unit.name}: ${UNIT_STATE[unit.status] ?? unit.status}`} alt={`Unit ${unit.name}`} keyboard={false} zIndexOffset={-100}>
            <Tooltip direction="top" offset={[0, -8]} className="sit-tip">
              <strong>{unit.name}</strong><br />{unit.agency} · {UNIT_STATE[unit.status] ?? unit.status}{unit.simulation_run_id ? ' · simulated' : ''}
            </Tooltip>
          </Marker>
        ))}

        {located.map(([incident, position]) => {
          const selected = incident.id === selectedId
          const held = heldIds.has(incident.id)
          const attention = attentionIds?.has(incident.id) ?? false
          return (
            <Marker key={incident.id} position={position}
              icon={divIcon(incidentSvg(incident.priority, { held, count: incident.members.length, simulated: incident.simulated, selected, attention }), 32, selected ? 'sit-incident is-selected' : 'sit-incident')}
              title={`${incident.primary?.report?.summary ?? incident.id} (${incident.priority ?? 'not assessed'}${held ? ', held for a person' : ''}${attention ? ', needs resources' : ''})`}
              alt={`Incident ${incident.id}`} zIndexOffset={selected ? 1000 : (rank[incident.priority ?? ''] ?? 0) * 10}
              eventHandlers={{ click: () => onSelect(incident.id), keypress: (e) => { if ((e.originalEvent as KeyboardEvent).key === 'Enter') onSelect(incident.id) } }}>
              <Tooltip direction="top" offset={[0, -14]} className="sit-tip">
                <strong>{incident.primary?.report?.summary ?? incident.id}</strong><br />
                {incident.location?.locality ?? ''} · {incident.priority ?? 'not yet assessed'}{held ? ' · held for a person' : ''}{attention ? ' · needs resources' : ''}{incident.simulated ? ' · simulated' : ''}
              </Tooltip>
            </Marker>
          )
        })}
      </MapContainer>
    </div>
  )
}

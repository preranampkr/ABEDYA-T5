import 'leaflet/dist/leaflet.css'
import L, { type LatLngBoundsExpression, type Map as LeafletMap } from 'leaflet'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Crosshair, Maximize, Minus, Plus } from 'lucide-react'
import { MapContainer, Marker, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet'
import { SEVERITY_COLOUR } from '../identity'
import { dispatchRange, isActiveOrder, isPendingDecision, unitPosition, type IncidentView, type UnitRow } from '../model'
import { formatCoord, niceScale } from './model'
import { SectionHead } from './parts'
import { PRIORITY_WORD } from './format'

type LatLng = [number, number]
const DEFAULT_CENTER: LatLng = [13.34, 74.75]
const CARBON = '#0a0a0a'
const WHITE = '#eae8e1'

const at = (i: IncidentView): LatLng | null =>
  typeof i.location?.latitude === 'number' && typeof i.location?.longitude === 'number' ? [i.location.latitude, i.location.longitude] : null

// ------------------------------------------------------------------ markers (shape carries meaning)

function incidentSvg(priority: string | null, o: { held: boolean; count: number; simulated: boolean }) {
  const c = SEVERITY_COLOUR[priority ?? ''] ?? '#8a877f'
  const dash = o.simulated ? ' stroke-dasharray="2.5 2"' : ''
  const shape = priority === 'critical'
    ? `<path d="M15 3.5 26.5 15 15 26.5 3.5 15Z" fill="${CARBON}" stroke="${c}" stroke-width="1.8"${dash}/><path d="M15 10.5 19.5 15 15 19.5 10.5 15Z" fill="${c}"/>`
    : priority === 'high'
    ? `<path d="M15 4.5 26 24.5H4Z" fill="${CARBON}" stroke="${c}" stroke-width="1.8" stroke-linejoin="miter"${dash}/><path d="M15 13 18.6 20.5H11.4Z" fill="${c}"/>`
    : priority === 'medium'
    ? `<circle cx="15" cy="15" r="8.5" fill="${CARBON}" stroke="${c}" stroke-width="1.6"${dash}/><circle cx="15" cy="15" r="2.6" fill="${c}"/>`
    : `<circle cx="15" cy="15" r="5.5" fill="${CARBON}" stroke="${c}" stroke-width="1.5"${dash}/>`
  const held = o.held
    ? `<circle cx="15" cy="15" r="13.6" fill="none" stroke="#e98a32" stroke-width="1.3" stroke-dasharray="2.6 2.6"/><rect x="22" y="0.5" width="7.5" height="7.5" fill="#e98a32"/><path d="M24.6 2.4v3.6M27 2.4v3.6" stroke="${CARBON}" stroke-width="1.1"/>`
    : ''
  const count = o.count > 1
    ? `<rect x="0.5" y="21.5" width="9" height="8" fill="${WHITE}"/><text x="5" y="28" text-anchor="middle" font-size="7" font-weight="700" font-family="Reddit Mono,monospace" fill="${CARBON}">${Math.min(o.count, 9)}</text>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30">${held}${shape}${count}</svg>`
}

function unitSvg(status: string, simulated: boolean) {
  const dash = simulated ? ' stroke-dasharray="2 1.6"' : ''
  if (status === 'available') return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" fill="${CARBON}" stroke="#43a66f" stroke-width="1.6"${dash}/><path d="M5.5 8h5M8 5.5v5" stroke="#43a66f" stroke-width="1.3"/></svg>`
  if (status === 'deployed') return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" fill="${WHITE}" stroke="${CARBON}" stroke-width="1"${dash}/><path d="M5 8h5.5M8.5 5.6 10.9 8 8.5 10.4" stroke="${CARBON}" stroke-width="1.4" fill="none"/></svg>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" fill="${CARBON}" stroke="#8a877f" stroke-width="1.3"${dash}/><path d="M4 12 12 4" stroke="#8a877f" stroke-width="1.3"/></svg>`
}

const iconCache = new Map<string, L.DivIcon>()
function divIcon(html: string, size: number, className: string) {
  const key = `${className}|${html}`
  let icon = iconCache.get(key)
  if (!icon) {
    icon = L.divIcon({ html, className: `cx-icon ${className}`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] })
    iconCache.set(key, icon)
  }
  return icon
}

// ------------------------------------------------------------------ map wiring

function Bridge({ onMap }: { onMap: (m: LeafletMap) => void }) {
  const map = useMap()
  useEffect(() => { onMap(map) }, [map, onMap])
  return null
}

/** Frames everything once, follows the selection, and re-measures when the layout changes. */
function Camera({ points, focus, layoutKey }: { points: LatLng[]; focus: LatLng | null; layoutKey: string }) {
  const map = useMap()
  const framed = useRef(false)
  useEffect(() => {
    if (framed.current || points.length === 0) return
    framed.current = true
    map.fitBounds(points as LatLngBoundsExpression, { padding: [48, 48], maxZoom: 12 })
  }, [map, points])
  useEffect(() => {
    if (!focus) return
    const zoom = Math.max(map.getZoom(), 12)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) map.setView(focus, zoom)
    else map.flyTo(focus, zoom, { duration: 0.55, easeLinearity: 0.3 })
  }, [map, focus])
  useEffect(() => {
    const id = window.setTimeout(() => map.invalidateSize(), 200)
    return () => window.clearTimeout(id)
  }, [map, layoutKey])
  return null
}

// ------------------------------------------------------------------ instrument layer

type Layers = { grid: boolean; incidents: boolean; units: boolean; dispatch: boolean; proposal: boolean; reports: boolean }
const LAYER_LABEL: Array<[keyof Layers, string]> = [['incidents', 'Incidents'], ['units', 'Units'], ['dispatch', 'Dispatch'], ['proposal', 'Proposal'], ['reports', 'Reports'], ['grid', 'Grid']]

interface Proposal { unitId: string | null; alternatives: string[]; limitKm: number | null; pending: boolean }

function proposalOf(incident: IncidentView | null): Proposal | null {
  if (!incident) return null
  const a = incident.actions.filter((x) => x.action_type === 'raksha.dispatch_unit').sort((x, y) => y.created_at.localeCompare(x.created_at))[0]
  if (!a) return null
  const args = (a.args ?? {}) as { unitId?: string; alternatives?: Array<{ id: string }> }
  const range = dispatchRange(a)
  return {
    unitId: args.unitId ?? null,
    alternatives: (args.alternatives ?? []).map((x) => x.id),
    limitKm: range && range.kind !== 'no_unit' ? range.limitKm : null,
    pending: isPendingDecision(a),
  }
}

function Instruments({ map, selected, units, selectedUnitId, layers }: {
  map: LeafletMap; selected: IncidentView | null; units: UnitRow[]; selectedUnitId: string | null; layers: Layers
}) {
  const [, setTick] = useState(0)
  useEffect(() => {
    let frame = 0
    const bump = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setTick((t) => t + 1)) }
    map.on('move zoom resize viewreset', bump)
    return () => { cancelAnimationFrame(frame); map.off('move zoom resize viewreset', bump) }
  }, [map])

  const size = map.getSize()
  const b = map.getBounds()
  const pt = (ll: LatLng) => map.latLngToContainerPoint(ll)

  // Graticule: the largest round step that still gives four or more lines across.
  const span = b.getEast() - b.getWest()
  const step = [1, 0.5, 0.25, 0.1, 0.05, 0.025, 0.01, 0.005, 0.0025].find((s) => span / s >= 4) ?? 0.0025
  const digits = step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3
  const lats: number[] = []
  for (let v = Math.ceil(b.getSouth() / step) * step; v <= b.getNorth() && lats.length < 40; v += step) lats.push(v)
  const lngs: number[] = []
  for (let v = Math.ceil(b.getWest() / step) * step; v <= b.getEast() && lngs.length < 40; v += step) lngs.push(v)

  const focus = selected ? at(selected) : null
  const p = focus ? pt(focus) : null
  const proposal = proposalOf(selected)
  const unitPos = (id: string | null) => {
    const u = id ? units.find((x) => x.id === id) : undefined
    const pos = u ? unitPosition(u) : null
    return u && pos ? { unit: u, pos, p: pt(pos) } : null
  }
  const chosen = proposal ? unitPos(proposal.unitId) : null
  const alternatives = proposal ? proposal.alternatives.map(unitPos).filter((x): x is NonNullable<typeof x> => x !== null) : []
  const limitPx = p && focus && proposal?.limitKm ? p.y - pt([focus[0] + proposal.limitKm / 111.32, focus[1]]).y : null
  const km = (a: LatLng, z: LatLng) => (map.distance(a, z) / 1000).toFixed(1)
  const reportPoints = selected && focus ? selected.members.flatMap((m) => {
    const r = m.report
    if (!r || typeof r.location.latitude !== 'number' || typeof r.location.longitude !== 'number') return []
    const ll: LatLng = [r.location.latitude, r.location.longitude]
    return map.distance(ll, focus) < 30 ? [] : [{ id: r.id, p: pt(ll) }]
  }) : []
  const picked = unitPos(selectedUnitId)

  return (
    <svg className="cx-instruments" width={size.x} height={size.y} aria-hidden="true">
      {layers.grid && (
        <g className="cx-grat">
          {lats.map((v) => { const y = pt([v, b.getWest()]).y; return <g key={`la${v}`}><line x1={0} x2={size.x} y1={y} y2={y} /><text x={6} y={y - 4}>{v.toFixed(digits)}°N</text></g> })}
          {lngs.map((v) => { const x = pt([b.getSouth(), v]).x; return <g key={`lo${v}`}><line y1={0} y2={size.y} x1={x} x2={x} /><text x={x + 4} y={52}>{v.toFixed(digits)}°E</text></g> })}
        </g>
      )}

      {layers.proposal && p && limitPx !== null && limitPx > 0 && (
        <g className="cx-limit">
          <circle cx={p.x} cy={p.y} r={limitPx} />
          <text x={p.x + 6} y={p.y - limitPx + 14}>RANGE LIMIT {proposal!.limitKm} KM</text>
        </g>
      )}

      {layers.reports && p && reportPoints.map((r) => (
        <g key={r.id} className="cx-rpt">
          <line x1={p.x} y1={p.y} x2={r.p.x} y2={r.p.y} />
          <rect x={r.p.x - 3} y={r.p.y - 3} width={6} height={6} />
          <text x={r.p.x + 6} y={r.p.y + 3}>{r.id}</text>
        </g>
      ))}

      {layers.proposal && p && focus && alternatives.map((a) => (
        <g key={a.unit.id} className="cx-alt">
          <line x1={p.x} y1={p.y} x2={a.p.x} y2={a.p.y} />
          <text x={a.p.x + (a.p.x > size.x * 0.6 ? -12 : 12)} y={a.p.y - 6} textAnchor={a.p.x > size.x * 0.6 ? 'end' : 'start'}>ALT · {km(focus, a.pos)} KM</text>
        </g>
      ))}
      {layers.proposal && p && focus && chosen && (
        <g className={`cx-chosen ${proposal!.pending ? 'is-pending' : ''}`}>
          <line x1={p.x} y1={p.y} x2={chosen.p.x} y2={chosen.p.y} />
          <rect x={chosen.p.x - 12} y={chosen.p.y - 12} width={24} height={24} />
          <text x={chosen.p.x + (chosen.p.x > size.x * 0.6 ? -18 : 18)} y={chosen.p.y + 4} textAnchor={chosen.p.x > size.x * 0.6 ? 'end' : 'start'}>
            {proposal!.pending ? 'PROPOSED' : 'SENT'} · {km(focus, chosen.pos)} KM
          </text>
        </g>
      )}

      {picked && (
        <g className="cx-picked">
          <path d={`M${picked.p.x - 14} ${picked.p.y - 8}V${picked.p.y - 14}H${picked.p.x - 8}M${picked.p.x + 8} ${picked.p.y - 14}H${picked.p.x + 14}V${picked.p.y - 8}M${picked.p.x - 14} ${picked.p.y + 8}V${picked.p.y + 14}H${picked.p.x - 8}M${picked.p.x + 8} ${picked.p.y + 14}H${picked.p.x + 14}V${picked.p.y + 8}`} />
          <text x={picked.p.x + 18} y={picked.p.y + 4}>{picked.unit.name}</text>
        </g>
      )}

      {p && selected && (
        <g className={`cx-reticle is-${selected.priority ?? 'none'}`} transform={`translate(${p.x} ${p.y})`}>
          <circle r={34} className="cx-ret-outer" />
          <circle r={20} />
          <path d="M-46 0H-26M26 0H46M0 -46V-26M0 26V46" />
          <path d="M-26 -20V-26H-20M20 -26H26V-20M-26 20V26H-20M20 26H26V20" />
          <path d="M24 -24 42 -42H160" className="cx-ret-lead" />
          <rect x={42} y={-60} width={118} height={17} />
          <text x={48} y={-48}>{selected.id} · {selected.priority ? PRIORITY_WORD[selected.priority] : 'UNASSESSED'}</text>
        </g>
      )}
    </svg>
  )
}

function Readouts({ map, onFrame, onCentre, canCentre }: { map: LeafletMap; onFrame: () => void; onCentre: () => void; canCentre: boolean }) {
  const [cursor, setCursor] = useState<L.LatLng | null>(null)
  const [, setTick] = useState(0)
  useEffect(() => {
    const move = (e: L.LeafletMouseEvent) => setCursor(e.latlng)
    const out = () => setCursor(null)
    const bump = () => setTick((t) => t + 1)
    map.on('mousemove', move)
    map.on('mouseout', out)
    map.on('moveend zoomend resize', bump)
    return () => { map.off('mousemove', move); map.off('mouseout', out); map.off('moveend zoomend resize', bump) }
  }, [map])
  const size = map.getSize()
  const y = size.y / 2
  const per100 = size.x > 120 ? map.distance(map.containerPointToLatLng([0, y]), map.containerPointToLatLng([100, y])) : 0
  const scale = niceScale(per100 * 1.3)
  const scalePx = per100 ? (scale.metres / per100) * 100 : 0
  const ll = cursor ?? map.getCenter()
  return (
    <>
      <div className="cx-map-readout" aria-live="off">
        <span>{cursor ? 'Cursor' : 'Centre'}</span>
        <b>{formatCoord(ll.lat, 'lat')}</b>
        <b>{formatCoord(ll.lng, 'lng')}</b>
        <span>Z{map.getZoom()}</span>
      </div>
      <div className="cx-map-tools" role="group" aria-label="Map controls">
        <button type="button" onClick={() => map.zoomIn()} aria-label="Zoom in" title="Zoom in"><Plus size={14} /></button>
        <button type="button" onClick={() => map.zoomOut()} aria-label="Zoom out" title="Zoom out"><Minus size={14} /></button>
        <button type="button" onClick={onFrame} aria-label="Frame every incident and unit" title="Frame all"><Maximize size={13} /></button>
        <button type="button" onClick={onCentre} disabled={!canCentre} aria-label="Centre on the selected incident" title="Centre on selection"><Crosshair size={14} /></button>
      </div>
      <div className="cx-map-scale">
        <span className="cx-scale-bar" style={{ width: `${Math.round(scalePx)}px` }}><i /><i /></span>
        <span>{scale.label}</span>
        <span className="cx-scale-sep" />
        <span>WGS84 · straight-line distances</span>
      </div>
      <svg className="cx-north" width="22" height="30" viewBox="0 0 22 30" aria-label="North is up"><path d="M11 2 17 16H5Z" /><text x="11" y="28">N</text></svg>
    </>
  )
}

/**
 * 02: the geospatial operating surface. OpenStreetMap tiles under an instrument layer that is
 * drawn only from records: incident and unit positions, dispatch links, the RAKSHA proposal with
 * its alternatives and the server's range limit, and where each grouped report was sent from.
 */
export default function Surface({ incidents, units, selected, selectedUnitId, heldIds, onSelect, onSelectUnit, layoutKey }: {
  incidents: IncidentView[]
  units: UnitRow[]
  selected: IncidentView | null
  selectedUnitId: string | null
  heldIds: Set<string>
  onSelect: (id: string) => void
  onSelectUnit: (id: string) => void
  layoutKey: string
}) {
  const [map, setMap] = useState<LeafletMap | null>(null)
  const [layers, setLayers] = useState<Layers>({ grid: true, incidents: true, units: true, dispatch: true, proposal: true, reports: true })
  const located = useMemo(() => incidents.map((i) => [i, at(i)] as const).filter((x): x is readonly [IncidentView, LatLng] => x[1] !== null), [incidents])
  const placedUnits = useMemo(() => units.map((u) => [u, unitPosition(u)] as const).filter((x): x is readonly [UnitRow, LatLng] => x[1] !== null), [units])
  const unitsById = useMemo(() => new Map(units.map((u) => [u.id, u])), [units])
  const routes = useMemo(() => located.flatMap(([incident, to]) => {
    const order = incident.activeOrder
    const unit = order && isActiveOrder(order) ? unitsById.get(order.unit_id) : undefined
    const from = unit ? unitPosition(unit) : null
    return from ? [{ id: `${incident.id}-${order!.id}`, from, to, incidentId: incident.id }] : []
  }), [located, unitsById])
  const points = useMemo(() => [...located.map(([, p]) => p), ...placedUnits.map(([, p]) => p)], [located, placedUnits])
  const focus = selected ? at(selected) : null
  const rank: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 }
  const onMap = useCallback((m: LeafletMap) => setMap(m), [])
  const frame = () => { if (map && points.length) map.fitBounds(points as LatLngBoundsExpression, { padding: [48, 48], maxZoom: 12 }) }
  const centre = () => { if (map && focus) map.flyTo(focus, Math.max(map.getZoom(), 13), { duration: 0.5 }) }

  return (
    <section className="cx-panel cx-surface" aria-labelledby="cx-surface-title">
      <SectionHead no="02" title="Geospatial surface" id="cx-surface-title">
        <div className="cx-layers" role="group" aria-label="Map layers">
          {LAYER_LABEL.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={layers[key]} onClick={() => setLayers((l) => ({ ...l, [key]: !l[key] }))}>{label}</button>
          ))}
        </div>
      </SectionHead>
      <div className="cx-map">
        <MapContainer center={DEFAULT_CENTER} zoom={10} zoomControl={false} scrollWheelZoom attributionControl style={{ height: '100%', width: '100%' }}>
          <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
          <Bridge onMap={onMap} />
          <Camera points={points} focus={focus} layoutKey={layoutKey} />

          {layers.dispatch && routes.map((r) => (
            <Polyline key={r.id} positions={[r.from, r.to]} interactive={false}
              pathOptions={{ color: WHITE, weight: r.incidentId === selected?.id ? 1.8 : 1, dashArray: '5 4', opacity: r.incidentId === selected?.id ? 0.95 : 0.4 }} />
          ))}

          {layers.units && placedUnits.map(([unit, position]) => (
            <Marker key={unit.id} position={position} icon={divIcon(unitSvg(unit.status, !!unit.simulation_run_id), 16, 'cx-unit')}
              title={`${unit.name}: ${unit.status}`} alt={`Unit ${unit.name}`} keyboard={false} zIndexOffset={-100}
              eventHandlers={{ click: () => onSelectUnit(unit.id) }}>
              <Tooltip direction="top" offset={[0, -8]} className="cx-tip">
                <strong>{unit.name}</strong><br />{unit.agency} · {unit.status === 'rest' ? 'unavailable' : unit.status}{unit.simulation_run_id ? ' · simulated' : ''}
              </Tooltip>
            </Marker>
          ))}

          {layers.incidents && located.map(([incident, position]) => {
            const held = heldIds.has(incident.id)
            const isSel = incident.id === selected?.id
            return (
              <Marker key={incident.id} position={position}
                icon={divIcon(incidentSvg(incident.priority, { held, count: incident.members.length, simulated: incident.simulated }), 30, 'cx-incident')}
                title={`${incident.id}: ${incident.primary?.report?.summary ?? ''} (${incident.priority ?? 'not assessed'}${held ? ', held for a person' : ''})`}
                alt={`Incident ${incident.id}`} zIndexOffset={isSel ? 1000 : (rank[incident.priority ?? ''] ?? 0) * 10}
                eventHandlers={{ click: () => onSelect(incident.id), keypress: (e) => { if ((e.originalEvent as KeyboardEvent).key === 'Enter') onSelect(incident.id) } }}>
                <Tooltip direction="top" offset={[0, -14]} className="cx-tip">
                  <strong>{incident.id}</strong> · {incident.priority ?? 'not yet assessed'}<br />
                  {incident.primary?.report?.summary ?? ''}<br />
                  {incident.location?.locality ?? ''}{held ? ' · held for a person' : ''}{incident.simulated ? ' · simulated' : ''}
                </Tooltip>
              </Marker>
            )
          })}
        </MapContainer>
        {map && <Instruments map={map} selected={selected} units={units} selectedUnitId={selectedUnitId} layers={layers} />}
        {map && <Readouts map={map} onFrame={frame} onCentre={centre} canCentre={!!focus} />}
        <div className="cx-legend" aria-label="Map key">
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2 14.8 8 8 14.8 1.2 8Z" className="k-crit" /></svg>Critical</span>
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 14.6 13.8H1.4Z" className="k-high" /></svg>High</span>
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5" className="k-med" /></svg>Med</span>
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" className="k-held" /></svg>Held</span>
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" className="k-ready" /></svg>Ready</span>
          <span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" className="k-deployed" /></svg>Deployed</span>
        </div>
      </div>
    </section>
  )
}

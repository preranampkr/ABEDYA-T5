// Environmental intelligence view model: latest conditions per place, rivers, satellite passes,
// indicators and source health, from the loaded snapshot. Pure and read-only.
import { isStale, KIND_LABEL, type EnvKind } from '../../../packages/environment/index.ts'
import type { EnvSourceRow, ObservationRow, RiskRow } from './model.ts'

export { KIND_LABEL }

export interface PlaceConditions {
  key: string
  place: string
  latitude: number
  longitude: number
  model: ObservationRow | null
  forecast: ObservationRow | null
  rain24h: number | null
  rainNow: number | null
  forecast24h: number | null
  indicator: RiskRow | null
  stale: boolean
  simulated: boolean
}
export interface RiverConditions {
  key: string
  place: string
  latitude: number
  longitude: number
  discharge: number | null
  median: number | null
  ratio: number | null
  peakNext7d: number | null
  stale: boolean
  simulated: boolean
  source: ObservationRow
}
export interface EnvironmentPicture {
  places: PlaceConditions[]
  rivers: RiverConditions[]
  passes: ObservationRow[]
  observed: ObservationRow[]
  sources: Array<EnvSourceRow & { warning: string | null }>
  lastUpdate: string | null
  attributions: string[]
  heaviest: PlaceConditions | null
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const cell = (o: ObservationRow) => `${o.simulation_run_id ?? 'live'}|${(o.latitude ?? 0).toFixed(2)},${(o.longitude ?? 0).toFixed(2)}`

export function buildEnvironment(rows: ObservationRow[], risks: RiskRow[], sources: EnvSourceRow[], now: number): EnvironmentPicture {
  const withKind = rows.filter((r) => r.kind && r.latitude != null && r.longitude != null)
  const newest = new Map<string, ObservationRow>()
  for (const r of withKind) {
    const k = `${r.kind}|${r.source_id}|${cell(r)}`
    const have = newest.get(k)
    if (!have || (r.source_time ?? r.observed_at) > (have.source_time ?? have.observed_at)) newest.set(k, r)
  }
  const latest = [...newest.values()]
  const riskByObservation = new Map(risks.map((k) => [k.observation_id, k]))

  const placeMap = new Map<string, PlaceConditions>()
  for (const r of latest.filter((x) => x.source_id === 'open-meteo' || x.source_id === 'open-meteo-forecast' || x.kind === 'observed')) {
    const k = cell(r)
    const p = placeMap.get(k) ?? {
      key: k, place: String(r.metrics.place ?? r.district), latitude: r.latitude!, longitude: r.longitude!, model: null, forecast: null,
      rain24h: null, rainNow: null, forecast24h: null, indicator: null, stale: true, simulated: !!r.simulation_run_id,
    }
    if (r.kind === 'model_estimate') {
      p.model = r
      p.rain24h = n(r.metrics.precipitation_24h_mm)
      p.rainNow = n(r.metrics.precipitation_mm)
      p.indicator = riskByObservation.get(r.id) ?? null
      p.stale = isStale(r.source_id ?? 'open-meteo', r.source_time, now)
    }
    if (r.kind === 'forecast') {
      p.forecast = r
      p.forecast24h = n(r.metrics.precipitation_next_24h_mm)
    }
    placeMap.set(k, p)
  }
  const rivers: RiverConditions[] = latest.filter((r) => r.source_id === 'glofas' && r.kind === 'model_estimate').map((r) => {
    const fc = latest.find((f) => f.source_id === 'glofas' && f.kind === 'forecast' && cell(f) === cell(r))
    return {
      key: cell(r), place: String(r.metrics.place ?? r.district), latitude: r.latitude!, longitude: r.longitude!,
      discharge: n(r.metrics.river_discharge_m3s), median: n(r.metrics.median_30d_m3s), ratio: n(r.metrics.discharge_ratio),
      peakNext7d: fc ? n(fc.metrics.peak_discharge_next_7d_m3s) : null,
      stale: isStale('glofas', r.source_time, now), simulated: !!r.simulation_run_id, source: r,
    }
  })
  const passes = latest.filter((r) => r.kind === 'satellite_pass').sort((a, b) => (b.source_time ?? '').localeCompare(a.source_time ?? ''))
  const places = [...placeMap.values()].sort((a, b) => (b.rain24h ?? -1) - (a.rain24h ?? -1))
  const sourcesOut = sources.map((s) => ({
    ...s,
    warning: s.state === 'unavailable' ? `Unavailable: ${s.message ?? 'no response'}`
      : s.state === 'stale' ? 'Data is stale'
        : s.state === 'requires_credentials' ? `Needs ${s.requires ?? 'credentials'}`
          : s.state === 'not_implemented' ? (s.message ?? 'Not available')
            : now - Date.parse(s.checked_at) > 2 * 3600_000 ? 'Not checked in the last 2 hours (is the worker running?)' : null,
  }))
  return {
    places, rivers, passes,
    observed: latest.filter((r) => r.kind === 'observed'),
    sources: sourcesOut,
    lastUpdate: withKind.map((r) => r.observed_at).sort().at(-1) ?? null,
    attributions: [...new Set(latest.map((r) => r.attribution).filter((a): a is string => !!a))],
    heaviest: places.find((p) => p.model && !p.stale) ?? null,
  }
}

export const kindLabel = (k: EnvKind | null | undefined) => (k ? KIND_LABEL[k] : 'Unknown kind')

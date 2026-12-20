import type { AgentDb } from '../db.ts'

// Environmental feeds from free, openly licensed sources. Each adapter runs on its own with a
// timeout: a failing source records its status and nothing else, so it can never affect reports,
// agents or dispatch. Parsers are pure so they are tested against recorded responses.
//
// Sources and licences (verified 2026-12-20):
// - Open-Meteo forecast API: model estimates and forecasts, CC BY 4.0; the hosted API is free for
//   non-commercial and open-source use (no key). Credit: "Weather data by Open-Meteo.com".
// - GloFAS river discharge via the Open-Meteo flood API: Copernicus Emergency Management Service
//   model data, free, full and open under EU law. Credit: Copernicus Service information.
// - Copernicus Sentinel-1 (Copernicus Data Space catalogue) and Sentinel-2 (Earth Search, AWS
//   Open Data): scene metadata only; free, full and open. Credit: "Copernicus Sentinel data".
// - NASA GPM IMERG: catalogue checked anonymously; data needs a free NASA Earthdata login, not
//   ingested yet.
// - Weather radar: no free, openly licensed live radar for India was found.

export interface EnvObservation {
  kind: 'observed' | 'model_estimate' | 'forecast' | 'satellite_pass'
  source: string
  sourceId: string
  district: string
  latitude: number
  longitude: number
  sourceTime: string
  validUntil?: string | null
  confidence: number
  dedupeKey: string
  metrics: Record<string, unknown>
  area?: Record<string, unknown> | null
  attribution: string
  simulationRunId?: string | null
}

export interface SourceStatus {
  sourceId: string
  label: string
  state: 'available' | 'stale' | 'unavailable' | 'requires_credentials' | 'not_implemented'
  latestDataTime?: string | null
  message?: string | null
  attribution?: string | null
  licence?: string | null
  requires?: string | null
}

export interface EnvPoint { name: string; district: string; latitude: number; longitude: number }

/** Udupi district: taluk centres for rain, and three river reaches for discharge. */
export const RAIN_POINTS: EnvPoint[] = [
  { name: 'Udupi', district: 'Udupi', latitude: 13.3409, longitude: 74.7421 },
  { name: 'Brahmavar', district: 'Udupi', latitude: 13.4255, longitude: 74.7449 },
  { name: 'Kundapura', district: 'Udupi', latitude: 13.6269, longitude: 74.6899 },
  { name: 'Byndoor', district: 'Udupi', latitude: 13.8667, longitude: 74.6333 },
  { name: 'Karkala', district: 'Udupi', latitude: 13.2142, longitude: 74.9932 },
  { name: 'Kaup', district: 'Udupi', latitude: 13.2299, longitude: 74.7469 },
  { name: 'Hebri', district: 'Udupi', latitude: 13.4627, longitude: 75.013 },
]
export const RIVER_POINTS: EnvPoint[] = [
  { name: 'Sita river, Barkur', district: 'Udupi', latitude: 13.47, longitude: 74.76 },
  { name: 'Swarna river, Udupi', district: 'Udupi', latitude: 13.36, longitude: 74.78 },
  { name: 'Souparnika river, Kundapura', district: 'Udupi', latitude: 13.63, longitude: 74.7 },
]
export const DISTRICT_BBOX: [number, number, number, number] = [74.55, 13.05, 75.15, 13.95]
const CENTRE = { latitude: 13.5, longitude: 74.85 }

const OM_CREDIT = 'Weather data by Open-Meteo.com (CC BY 4.0)'
const GLOFAS_CREDIT = 'Copernicus Service information (GloFAS), via Open-Meteo.com (CC BY 4.0)'
const SENTINEL_CREDIT = 'Copernicus Sentinel data'
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d
const iso = (t: string) => (/[zZ]|[+-]\d\d:\d\d$/.test(t) ? new Date(t) : new Date(`${t}Z`)).toISOString()

// --- Open-Meteo -------------------------------------------------------------------------------

export function openMeteoUrl(points: EnvPoint[]): string {
  return 'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${points.map((p) => p.latitude).join(',')}&longitude=${points.map((p) => p.longitude).join(',')}` +
    '&current=precipitation&hourly=precipitation&past_hours=24&forecast_hours=24&timezone=GMT'
}

interface OmLocation { current?: { time?: string; precipitation?: number }; hourly?: { time?: string[]; precipitation?: Array<number | null> } }

/** One model estimate (last 24 h) and one forecast (next 24 h) per point, keyed by the model hour. */
export function parseOpenMeteo(payload: unknown, points: EnvPoint[]): EnvObservation[] {
  const list = (Array.isArray(payload) ? payload : [payload]) as OmLocation[]
  if (list.length !== points.length) throw new Error(`Open-Meteo returned ${list.length} locations for ${points.length} points`)
  const out: EnvObservation[] = []
  list.forEach((loc, i) => {
    const p = points[i]
    const now = loc.current?.time
    const times = loc.hourly?.time ?? []
    const values = loc.hourly?.precipitation ?? []
    if (!now || times.length === 0 || times.length !== values.length) throw new Error(`Open-Meteo payload for ${p.name} is incomplete`)
    const hour = now.slice(0, 13) // one record per point and model hour
    const past = times.map((t, k) => [t, values[k]] as const).filter(([t]) => t.slice(0, 13) <= hour)
    const next = times.map((t, k) => [t, values[k]] as const).filter(([t]) => t.slice(0, 13) > hour)
    const sum = (rows: ReadonlyArray<readonly [string, number | null | undefined]>) => round(rows.reduce((a, [, v]) => a + (Number(v) || 0), 0))
    const at = { district: p.district, latitude: p.latitude, longitude: p.longitude }
    out.push({
      kind: 'model_estimate', source: `Open-Meteo model estimate, ${p.name}`, sourceId: 'open-meteo', ...at,
      sourceTime: iso(now), confidence: 0.5, dedupeKey: `open-meteo:model:${p.latitude},${p.longitude}:${hour}`,
      metrics: { place: p.name, precipitation_mm: loc.current?.precipitation ?? 0, precipitation_24h_mm: sum(past.slice(-24)) },
      attribution: OM_CREDIT,
    })
    if (next.length) {
      out.push({
        kind: 'forecast', source: `Open-Meteo forecast, ${p.name}`, sourceId: 'open-meteo-forecast', ...at,
        sourceTime: iso(now), validUntil: iso(next[next.length - 1][0]), confidence: 0.35,
        dedupeKey: `open-meteo:forecast:${p.latitude},${p.longitude}:${hour}`,
        metrics: { place: p.name, precipitation_next_24h_mm: sum(next), max_hourly_mm: round(Math.max(...next.map(([, v]) => Number(v) || 0))) },
        attribution: OM_CREDIT,
      })
    }
  })
  return out
}

// --- GloFAS via the Open-Meteo flood API --------------------------------------------------------

export function glofasUrl(points: EnvPoint[]): string {
  return 'https://flood-api.open-meteo.com/v1/flood' +
    `?latitude=${points.map((p) => p.latitude).join(',')}&longitude=${points.map((p) => p.longitude).join(',')}` +
    '&daily=river_discharge&past_days=30&forecast_days=7'
}

interface GlofasLocation { daily?: { time?: string[]; river_discharge?: Array<number | null> } }

/** Today's modelled discharge against its 30-day median, and the 7-day forecast peak. */
export function parseGlofas(payload: unknown, points: EnvPoint[], today: string): EnvObservation[] {
  const list = (Array.isArray(payload) ? payload : [payload]) as GlofasLocation[]
  if (list.length !== points.length) throw new Error(`GloFAS returned ${list.length} locations for ${points.length} points`)
  const out: EnvObservation[] = []
  list.forEach((loc, i) => {
    const p = points[i]
    const times = loc.daily?.time ?? []
    const q = loc.daily?.river_discharge ?? []
    const k = times.indexOf(today)
    if (k < 0 || q[k] == null) throw new Error(`GloFAS has no value for ${p.name} on ${today}`)
    const pastValues = q.slice(0, k).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b)
    const median = pastValues.length ? pastValues[Math.floor(pastValues.length / 2)] : null
    const ratio = median && median > 0 ? round((q[k] as number) / median, 2) : null
    const at = { district: p.district, latitude: p.latitude, longitude: p.longitude }
    out.push({
      kind: 'model_estimate', source: `GloFAS river discharge (model), ${p.name}`, sourceId: 'glofas', ...at,
      sourceTime: `${today}T00:00:00.000Z`, confidence: 0.3, dedupeKey: `glofas:model:${p.latitude},${p.longitude}:${today}`,
      metrics: { place: p.name, river_discharge_m3s: q[k], median_30d_m3s: median, discharge_ratio: ratio, grid_note: 'about 5 km grid; small coastal rivers may not be resolved' },
      attribution: GLOFAS_CREDIT,
    })
    const ahead = q.slice(k + 1).filter((v): v is number => typeof v === 'number')
    if (ahead.length) {
      out.push({
        kind: 'forecast', source: `GloFAS discharge forecast, ${p.name}`, sourceId: 'glofas', ...at,
        sourceTime: `${today}T00:00:00.000Z`, validUntil: `${times[times.length - 1]}T23:59:59.000Z`, confidence: 0.25,
        dedupeKey: `glofas:forecast:${p.latitude},${p.longitude}:${today}`,
        metrics: { place: p.name, peak_discharge_next_7d_m3s: Math.max(...ahead), median_30d_m3s: median },
        attribution: GLOFAS_CREDIT,
      })
    }
  })
  return out
}

// --- Sentinel scene metadata (STAC) --------------------------------------------------------------

interface StacItem { id?: string; bbox?: number[]; properties?: Record<string, unknown> }

export function parseStac(payload: unknown, mission: 'Sentinel-1' | 'Sentinel-2', sourceId: 'sentinel-1' | 'sentinel-2'): EnvObservation[] {
  const features = ((payload as { features?: StacItem[] })?.features ?? [])
  return features.filter((f) => f.id && typeof f.properties?.datetime === 'string').map((f) => ({
    kind: 'satellite_pass' as const,
    source: `${mission} scene ${f.id}`.slice(0, 120),
    sourceId, district: 'Udupi', ...CENTRE,
    sourceTime: new Date(String(f.properties!.datetime)).toISOString(),
    confidence: 0.9,
    dedupeKey: `${sourceId}:${f.id}`,
    metrics: {
      mission, sceneId: f.id,
      cloudCover: typeof f.properties!['eo:cloud_cover'] === 'number' ? round(f.properties!['eo:cloud_cover'] as number) : null,
      floodMapping: 'not_implemented',
      note: mission === 'Sentinel-1' ? 'Radar satellite: sees through cloud. Not weather radar.' : 'Optical: blocked by cloud.',
    },
    area: f.bbox && f.bbox.length === 4 ? { bbox: f.bbox.map((v) => round(v, 4)) } : null,
    attribution: `${SENTINEL_CREDIT} ${String(f.properties!.datetime).slice(0, 4)}`,
  }))
}

// --- Runner ------------------------------------------------------------------------------------

type Fetch = typeof fetch

async function getJson(fetchImpl: Fetch, url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal, headers: { 'User-Agent': 'abhedya-environment/1.0', ...(init.headers ?? {}) } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export interface FeedRunResult { recorded: number; duplicates: number; failed: string[]; statuses: SourceStatus[] }

/** Runs every adapter independently. Never throws. */
export async function runEnvironmentFeeds(db: AgentDb, fetchImpl: Fetch = fetch, now: Date = new Date()): Promise<FeedRunResult> {
  const result: FeedRunResult = { recorded: 0, duplicates: 0, failed: [], statuses: [] }
  const latest = (obs: EnvObservation[]) => obs.map((o) => o.sourceTime).sort().at(-1) ?? null
  const store = async (obs: EnvObservation[]) => {
    for (const o of obs) {
      const r = await db.rpc<{ duplicate: boolean }>('env_record_observation', { p_observation: o })
      if (r?.duplicate) result.duplicates++
      else result.recorded++
    }
  }
  const stac = (collection: string) => JSON.stringify({ collections: [collection], bbox: DISTRICT_BBOX, limit: 3, sortby: [{ field: 'properties.datetime', direction: 'desc' }] })
  const adapters: Array<{ status: Omit<SourceStatus, 'state'>; staleAfterMs: number; run: () => Promise<EnvObservation[]> }> = [
    {
      status: { sourceId: 'open-meteo', label: 'Open-Meteo rainfall (model estimates and forecasts)', attribution: OM_CREDIT, licence: 'CC BY 4.0; hosted API free for non-commercial and open-source use' },
      staleAfterMs: 3 * 3600_000,
      run: async () => parseOpenMeteo(await getJson(fetchImpl, openMeteoUrl(RAIN_POINTS)), RAIN_POINTS),
    },
    {
      status: { sourceId: 'glofas', label: 'GloFAS river discharge (model, via Open-Meteo)', attribution: GLOFAS_CREDIT, licence: 'Copernicus: free, full and open (EU law); Open-Meteo CC BY 4.0' },
      staleAfterMs: 2 * 86400_000,
      run: async () => parseGlofas(await getJson(fetchImpl, glofasUrl(RIVER_POINTS)), RIVER_POINTS, now.toISOString().slice(0, 10)),
    },
    {
      status: { sourceId: 'sentinel-1', label: 'Sentinel-1 radar satellite passes (Copernicus Data Space catalogue)', attribution: SENTINEL_CREDIT, licence: 'Copernicus: free, full and open (EU law)', requires: 'Scene download needs a free Copernicus account (not used yet)' },
      staleAfterMs: 14 * 86400_000,
      run: async () => parseStac(await getJson(fetchImpl, 'https://stac.dataspace.copernicus.eu/v1/search', { method: 'POST', body: stac('sentinel-1-grd'), headers: { 'Content-Type': 'application/json' } }), 'Sentinel-1', 'sentinel-1'),
    },
    {
      status: { sourceId: 'sentinel-2', label: 'Sentinel-2 optical satellite passes (Earth Search, AWS Open Data)', attribution: SENTINEL_CREDIT, licence: 'Copernicus: free, full and open (EU law)' },
      staleAfterMs: 14 * 86400_000,
      run: async () => parseStac(await getJson(fetchImpl, 'https://earth-search.aws.element84.com/v1/search', { method: 'POST', body: stac('sentinel-2-l2a'), headers: { 'Content-Type': 'application/json' } }), 'Sentinel-2', 'sentinel-2'),
    },
  ]
  for (const a of adapters) {
    try {
      const obs = await a.run()
      await store(obs)
      const newest = latest(obs)
      const stale = !newest || now.getTime() - Date.parse(newest) > a.staleAfterMs
      result.statuses.push({ ...a.status, state: stale ? 'stale' : 'available', latestDataTime: newest, message: `${obs.length} record(s) read` })
    } catch (error) {
      result.failed.push(a.status.sourceId)
      result.statuses.push({ ...a.status, state: 'unavailable', message: error instanceof Error ? error.message.slice(0, 300) : 'failed' })
    }
  }
  // NASA GPM IMERG: the catalogue is public; the data needs a free Earthdata login (not ingested).
  try {
    const cmr = await getJson(fetchImpl, 'https://cmr.earthdata.nasa.gov/search/granules.json?short_name=GPM_3IMERGHHE&version=07' +
      `&bounding_box=${DISTRICT_BBOX.join(',')}&sort_key=-start_date&page_size=1`) as { feed?: { entry?: Array<{ time_start?: string }> } }
    result.statuses.push({ sourceId: 'gpm-imerg', label: 'NASA GPM IMERG satellite rainfall (Early run)', state: 'requires_credentials',
      latestDataTime: cmr.feed?.entry?.[0]?.time_start ?? null, message: 'Latest half-hour product is listed; reading it needs a free NASA Earthdata login, not configured.',
      licence: 'NASA open data; acknowledge the source', requires: 'Free NASA Earthdata account' })
  } catch (error) {
    result.statuses.push({ sourceId: 'gpm-imerg', label: 'NASA GPM IMERG satellite rainfall (Early run)', state: 'unavailable',
      message: error instanceof Error ? error.message.slice(0, 300) : 'failed', requires: 'Free NASA Earthdata account' })
  }
  result.statuses.push({ sourceId: 'weather-radar', label: 'Weather radar', state: 'not_implemented',
    message: 'No free, openly licensed live weather radar for India was found. Satellite passes are not weather radar.' })
  for (const s of result.statuses) {
    try { await db.rpc('env_set_source_status', { p_status: s }) } catch { /* status is best effort */ }
  }
  return result
}

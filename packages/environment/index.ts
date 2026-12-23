// Environmental intelligence rules, shared by the worker (feeds and agents) and the operations
// screen. Pure functions: no network, no database.
//
// Four kinds of environmental data, never mixed up:
//   observed        measured on or near the ground (none of the free feeds provides this yet)
//   model_estimate  a model's estimate of what happened (Open-Meteo rain, GloFAS discharge)
//   forecast        a model's prediction of what will happen
//   satellite_pass  a satellite imaged the area (metadata only; no flood mapping yet)
// Rainfall, however heavy, is never treated as evidence that a place is flooded.

export type EnvKind = 'observed' | 'model_estimate' | 'forecast' | 'satellite_pass'

export const KIND_LABEL: Record<EnvKind, string> = {
  observed: 'Observed',
  model_estimate: 'Model estimate (not measured)',
  forecast: 'Forecast',
  satellite_pass: 'Satellite pass',
}

export interface EnvItem {
  id: string
  kind: EnvKind
  source: string
  sourceId: string
  sourceTime: string
  validUntil?: string | null
  ageMinutes?: number | null
  distanceKm?: number | null
  confidence?: number | null
  metrics: Record<string, unknown>
  attribution?: string | null
}

export interface EnvContext {
  observed: EnvItem[]
  modelEstimates: EnvItem[]
  forecasts: EnvItem[]
  satellitePasses: EnvItem[]
}

/** Minutes after which data of each source is stale. */
export const STALE_AFTER_MINUTES: Record<string, number> = {
  'open-meteo': 180,
  'open-meteo-forecast': 180,
  glofas: 2 * 24 * 60,
  'sentinel-1': 14 * 24 * 60,
  'sentinel-2': 14 * 24 * 60,
}

export function isStale(sourceId: string, sourceTime: string | null | undefined, now: number): boolean {
  if (!sourceTime) return true
  const limit = STALE_AFTER_MINUTES[sourceId] ?? 180
  return now - Date.parse(sourceTime) > limit * 60_000
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * NIRIKSHA's rainfall and river indicator for the new feeds (algorithm niriksha-env-2).
 * Model estimates alone can reach "moderate" at most: a rainfall indicator, never a flood
 * finding. Only an observed river level at or above its danger level can raise it further.
 */
export const NIRIKSHA_ENV_ALGORITHM = 'niriksha-env-2'
export function scoreEnvironment(metrics: Record<string, unknown>, kind: EnvKind):
  { level: 'low' | 'moderate' | 'high' | 'severe'; score: number; reasons: string[]; basis: string } {
  const reasons: string[] = []
  let score = 0
  const rain24 = num(metrics.precipitation_24h_mm) ?? 0
  const rainNow = num(metrics.precipitation_mm) ?? 0
  const ratio = num(metrics.discharge_ratio)
  const basis = kind === 'observed' ? 'observed' : 'model estimate, not measured'
  if (rain24 > 0) {
    const points = Math.min(40, Math.round(rain24 * 0.4))
    score += points
    reasons.push(`${rain24} mm rain in 24 h (${basis}) (+${points})`)
  }
  if (rainNow >= 10) {
    score += 10
    reasons.push(`${rainNow} mm in the last hour (${basis}) (+10)`)
  }
  if (ratio !== null && ratio >= 2) {
    const points = ratio >= 4 ? 20 : 10
    score += points
    reasons.push(`river discharge ${ratio}x its 30-day median (${basis}) (+${points})`)
  }
  const level = num(metrics.river_level_m)
  const danger = num(metrics.river_danger_level_m)
  if (kind === 'observed' && level !== null && danger !== null && level >= danger) {
    score += 40
    reasons.push(`river at ${level} m, at or above its danger level ${danger} m (observed) (+40)`)
  }
  if (kind !== 'observed') {
    if (score > 49) reasons.push('capped at moderate: model data alone is an indicator, not evidence of flooding')
    score = Math.min(49, score)
  }
  score = Math.min(100, score)
  const out = score >= 75 ? 'severe' : score >= 50 ? 'high' : score >= 25 ? 'moderate' : 'low'
  if (reasons.length === 0) reasons.push(`no significant rainfall or river signal (${basis})`)
  return { level: out, score, reasons, basis }
}

const mm = (v: unknown) => (num(v) === null ? '?' : `${num(v)} mm`)
const age = (m: number | null | undefined) => (m == null ? 'age unknown' : m < 90 ? `${m} min old` : `${Math.round(m / 60)} h old`)

/**
 * The environmental context as explicit, labelled sentences for an agent's explanation.
 * Observed, model-estimated and forecast conditions are always stated separately.
 */
export function describeEnvironment(ctx: EnvContext | null): { lines: string[]; counts: Record<EnvKind, number>; influencesScore: false; note: string } {
  const counts = {
    observed: ctx?.observed.length ?? 0,
    model_estimate: ctx?.modelEstimates.length ?? 0,
    forecast: ctx?.forecasts.length ?? 0,
    satellite_pass: ctx?.satellitePasses.length ?? 0,
  }
  if (!ctx) return { lines: [], counts, influencesScore: false, note: 'Environmental data unavailable.' }
  const lines: string[] = []
  for (const o of ctx.observed.slice(0, 2)) {
    lines.push(`Observed: ${JSON.stringify(o.metrics)} from ${o.source}, ${o.distanceKm ?? '?'} km away, ${age(o.ageMinutes)}.`)
  }
  const rain = ctx.modelEstimates.filter((e) => e.metrics.precipitation_24h_mm != null)[0]
  if (rain) {
    lines.push(`Model estimate (not measured): ${mm(rain.metrics.precipitation_24h_mm)} rain in 24 h, ${rain.distanceKm ?? '?'} km away (${rain.source}, ${age(rain.ageMinutes)}).`)
  }
  const river = ctx.modelEstimates.filter((e) => e.metrics.discharge_ratio != null)[0]
  if (river) {
    lines.push(`Model estimate (not measured): river discharge ${river.metrics.river_discharge_m3s} m³/s, ${river.metrics.discharge_ratio}x its 30-day median, ${river.distanceKm ?? '?'} km away (${river.source}).`)
  }
  const fc = ctx.forecasts.filter((e) => e.metrics.precipitation_next_24h_mm != null)[0]
  if (fc) lines.push(`Forecast: ${mm(fc.metrics.precipitation_next_24h_mm)} rain in the next 24 h (${fc.source}); a prediction, not a condition.`)
  const pass = ctx.satellitePasses[0]
  if (pass) lines.push(`Satellite: ${String(pass.metrics.mission ?? pass.sourceId)} imaged the area at ${pass.sourceTime}; flood mapping from the image is not implemented.`)
  const note = counts.observed
    ? 'Observed environmental evidence is listed for the reviewer; it does not change the score in this version.'
    : 'No observed environmental evidence nearby; model estimates and forecasts are context only and never change the score.'
  return { lines, counts, influencesScore: false, note }
}

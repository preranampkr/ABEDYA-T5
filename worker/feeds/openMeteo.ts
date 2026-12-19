import type { AgentDb } from '../db.ts'

// Same source and point as the existing DRISHTI endpoint (api/drishti/observations.ts).
const UDUPI = { district: 'Udupi', latitude: 13.3409, longitude: 74.7421 }
const URL =
  'https://api.open-meteo.com/v1/forecast?latitude=13.3409&longitude=74.7421' +
  '&current=wind_speed_10m,precipitation&hourly=precipitation&past_hours=24&forecast_hours=0&timezone=Asia%2FKolkata'

interface OpenMeteoPayload {
  current?: { time?: string; precipitation?: number; wind_speed_10m?: number }
  hourly?: { precipitation?: number[] }
}

/** NIRIKSHA's live feed: records one real observation; the agent turns it into a risk event. */
export async function recordOpenMeteoObservation(db: AgentDb, fetchImpl: typeof fetch = fetch): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetchImpl(URL, { signal: controller.signal })
    if (!response.ok) throw new Error(`Open-Meteo returned HTTP ${response.status}`)
    const payload = (await response.json()) as OpenMeteoPayload
    const rain24 = (payload.hourly?.precipitation ?? []).reduce((sum, value) => sum + (Number(value) || 0), 0)
    return await db.rpc<string>('niriksha_record_observation', {
      p_source: 'Open-Meteo forecast API (modelled, not an official warning)',
      p_district: UDUPI.district,
      p_latitude: UDUPI.latitude,
      p_longitude: UDUPI.longitude,
      p_observed_at: new Date().toISOString(),
      p_metrics: {
        precipitation_mm: payload.current?.precipitation ?? 0,
        precipitation_24h_mm: Math.round(rain24 * 10) / 10,
        wind_speed_kmh: payload.current?.wind_speed_10m ?? 0,
        source_time: payload.current?.time ?? null,
      },
      p_simulation_run_id: null,
    })
  } finally {
    clearTimeout(timeout)
  }
}

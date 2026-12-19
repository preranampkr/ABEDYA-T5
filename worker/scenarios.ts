import type { AgentDb } from './db.ts'

/**
 * The demo scenario used by the dashboard's "Run simulation" button and by
 * scripts/demo-scenario.mjs. Every record it creates carries the simulation run
 * id and a [SIMULATED]/[SIM] label; the database refuses to mix it with real
 * incidents or units. Agents act on it automatically under the simulated
 * execution policies; nothing here touches real operations.
 */
export interface ScenarioResult {
  runId: string
  units: string[]
  incidents: string[]
  observations: string[]
}

const BRAHMAVAR = { locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi' }

export async function seedBrahmavarFlood(db: AgentDb, ownerId: string): Promise<ScenarioResult> {
  const runId = await db.rpc<string>('sim_start_run', { p_scenario: 'Brahmavar river flood (simulated)', p_started_by: ownerId })
  const units: string[] = []
  for (const unit of [
    { name: 'Swift Water Rescue Team', agency: 'SDRF', capabilities: ['water_rescue', 'evacuation'], location: { label: 'Udupi SDRF base', ...BRAHMAVAR, locality: 'Udupi', latitude: 13.3409, longitude: 74.7421 } },
    { name: 'Medical Response Team', agency: 'District Health', capabilities: ['medical_triage', 'evacuation'], location: { label: 'Kundapura hospital', ...BRAHMAVAR, locality: 'Kundapura', latitude: 13.6269, longitude: 74.6899 } },
    { name: 'Relief Supply Convoy', agency: 'Civil Defense', capabilities: ['supply_distribution'], location: { label: 'Manipal depot', ...BRAHMAVAR, locality: 'Manipal', latitude: 13.3525, longitude: 74.7928 } },
  ]) {
    units.push(await db.rpc<string>('sim_create_unit', { p_run_id: runId, p_unit: unit }))
  }

  const observations = [
    await db.rpc<string>('niriksha_record_observation', {
      p_source: 'Simulated river gauge, Sita river',
      p_district: 'Udupi',
      p_latitude: 13.43,
      p_longitude: 74.75,
      p_observed_at: new Date().toISOString(),
      p_metrics: { precipitation_mm: 24, precipitation_24h_mm: 190, wind_speed_kmh: 42, river_level_m: 7.4, river_danger_level_m: 7 },
      p_simulation_run_id: runId,
    }),
  ]

  const incidents: string[] = []
  for (const report of [
    {
      category: 'flooding',
      urgency: 'critical',
      summary: 'Family of five stranded on roof as Sita river overflows',
      location: { label: 'Near Brahmavar bridge', ...BRAHMAVAR, latitude: 13.4361, longitude: 74.7425 },
      assistanceNeeds: ['rescue', 'evacuation'],
      reportedImpacts: { peopleAffected: 5, reportedInjuries: 0, vulnerablePeople: 2, peopleTrapped: 5 },
    },
    {
      category: 'medical_assistance',
      urgency: 'high',
      summary: 'Elderly man with chest pain cut off by flood water',
      location: { label: 'Handadi village', ...BRAHMAVAR, locality: 'Handadi', latitude: 13.4589, longitude: 74.7297 },
      assistanceNeeds: ['medical', 'evacuation'],
      reportedImpacts: { peopleAffected: 1, reportedInjuries: 1, vulnerablePeople: 1, peopleTrapped: 1 },
    },
    {
      // A second citizen reporting the same rooftop rescue about 300 m away: NIRIKSHA links it to
      // the first report's incident, so there is one dispatch and both citizens are kept informed.
      category: 'flooding',
      urgency: 'high',
      summary: 'Sita river overflowing at Brahmavar bridge, family on a roof needs a boat',
      location: { label: 'Brahmavar bridge road', ...BRAHMAVAR, latitude: 13.4385, longitude: 74.744 },
      assistanceNeeds: ['rescue'],
      reportedImpacts: { peopleAffected: 5, reportedInjuries: 0, vulnerablePeople: 2, peopleTrapped: 5 },
    },
  ]) {
    incidents.push(await db.rpc<string>('sim_create_incident', { p_run_id: runId, p_owner_id: ownerId, p_report: report }))
  }
  return { runId, units, incidents, observations }
}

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

/**
 * Deterministic Udupi flood replay: the same units, gauge reading and eleven
 * citizen reports, in the same order, every time. Like every scenario it lives
 * in its own simulation run, so it never appears in live_demo screens or KPIs
 * and is shown only in replay or QA mode.
 *
 * It deliberately contains:
 * - near-duplicates (BRB-1/BRB-2 on the Brahmavar bridge, MLP-1/MLP-2 at Malpe)
 *   that NIRIKSHA should consolidate into one incident each;
 * - a low-confidence report without coordinates (BRB-3) that cannot be linked
 *   automatically and is held for a person;
 * - a unit with no reported position and one far outside the district, so
 *   RAKSHA proposals show "distance unknown" and "out of range" honestly.
 */
export const UDUPI_REPLAY_SCENARIO = 'Udupi flood replay (deterministic)'

const place = (locality: string, taluk: string, latitude?: number, longitude?: number, label = locality) =>
  ({ label, locality, taluk, district: 'Udupi', ...(latitude != null ? { latitude, longitude } : {}) })

export const UDUPI_REPLAY_UNITS = [
  { key: 'SDRF-UDP', name: 'SDRF Swift Water Team', agency: 'SDRF', callSign: 'SDRF-UDP', personnelCount: 8, capabilities: ['water_rescue', 'evacuation'], location: place('Udupi', 'Udupi', 13.3409, 74.7421, 'Udupi SDRF base') },
  { key: 'FIRE-KDP', name: 'Kundapura Fire & Rescue', agency: 'Fire & Emergency', callSign: 'FIRE-KDP', personnelCount: 6, capabilities: ['water_rescue', 'debris_clearance'], location: place('Kundapura', 'Kundapura', 13.6269, 74.6899, 'Kundapura fire station') },
  { key: 'HLTH-BRM', name: 'Brahmavar Medical Team', agency: 'District Health', callSign: 'HLTH-BRM', personnelCount: 4, capabilities: ['medical_triage', 'evacuation'], location: place('Brahmavar', 'Brahmavar', 13.4255, 74.7449, 'Brahmavar health centre') },
  { key: 'CD-MNP', name: 'Manipal Relief Convoy', agency: 'Civil Defense', callSign: 'CD-MNP', personnelCount: 5, capabilities: ['supply_distribution'], location: place('Manipal', 'Udupi', 13.3525, 74.7928, 'Manipal depot') },
  { key: 'VOL-BOAT', name: 'Volunteer Boat (position not reported)', agency: 'Volunteer Corps', callSign: 'VOL-BOAT', personnelCount: 3, capabilities: ['water_rescue'], location: { label: 'Position not reported' } },
  { key: 'NDRF-SMG', name: 'NDRF Team, Shivamogga', agency: 'NDRF', callSign: 'NDRF-SMG', personnelCount: 20, capabilities: ['water_rescue', 'evacuation', 'medical_triage'], location: { label: 'Shivamogga NDRF camp', locality: 'Shivamogga', taluk: 'Shivamogga', district: 'Shivamogga', latitude: 13.9299, longitude: 75.5681 } },
] as const

export const UDUPI_REPLAY_REPORTS = [
  { key: 'BRB-1', category: 'flooding', urgency: 'critical', summary: 'Family of five on a roof as the Sita river overflows at Brahmavar bridge', location: place('Brahmavar', 'Brahmavar', 13.4361, 74.7425, 'Brahmavar bridge'), assistanceNeeds: ['rescue', 'evacuation'], reportedImpacts: { peopleAffected: 5, reportedInjuries: 0, vulnerablePeople: 2, peopleTrapped: 5 } },
  { key: 'BRB-2', category: 'flooding', urgency: 'high', summary: 'Sita river overflowing at Brahmavar bridge, family on a roof needs a boat', location: place('Brahmavar', 'Brahmavar', 13.4380, 74.7432, 'Brahmavar bridge road'), assistanceNeeds: ['rescue'], reportedImpacts: { peopleAffected: 5, reportedInjuries: 0, vulnerablePeople: 2, peopleTrapped: 5 } },
  { key: 'BRB-3', category: 'flooding', urgency: 'high', summary: 'Heard people shouting for help from a roof near the river', location: place('Brahmavar', 'Brahmavar', undefined, undefined, 'Somewhere near Brahmavar'), assistanceNeeds: ['rescue'], reportedImpacts: { peopleAffected: 0, reportedInjuries: 0, vulnerablePeople: 0, peopleTrapped: 0 } },
  { key: 'BKR-1', category: 'flooding', urgency: 'high', summary: 'Water entering twelve houses along the Sita river at Barkur', location: place('Barkur', 'Brahmavar', 13.4705, 74.7530, 'Barkur riverside'), assistanceNeeds: ['evacuation'], reportedImpacts: { peopleAffected: 40, reportedInjuries: 0, vulnerablePeople: 9, peopleTrapped: 0 } },
  { key: 'HND-1', category: 'medical_assistance', urgency: 'high', summary: 'Elderly man with chest pain cut off by flood water at Handadi', location: place('Handadi', 'Brahmavar', 13.4589, 74.7297, 'Handadi village'), assistanceNeeds: ['medical', 'evacuation'], reportedImpacts: { peopleAffected: 1, reportedInjuries: 1, vulnerablePeople: 1, peopleTrapped: 1 } },
  { key: 'KDP-1', category: 'waterlogging', urgency: 'medium', summary: 'Kundapura market road under knee-deep water, shops flooded', location: place('Kundapura', 'Kundapura', 13.6249, 74.6915, 'Kundapura market'), assistanceNeeds: ['transport'], reportedImpacts: { peopleAffected: 30, reportedInjuries: 0, vulnerablePeople: 0, peopleTrapped: 0 } },
  { key: 'KDP-2', category: 'food_water', urgency: 'high', summary: 'Koteshwara relief shelter running out of drinking water', location: place('Koteshwara', 'Kundapura', 13.6046, 74.6957, 'Koteshwara school shelter'), assistanceNeeds: ['food_water'], reportedImpacts: { peopleAffected: 120, reportedInjuries: 0, vulnerablePeople: 25, peopleTrapped: 0 } },
  { key: 'KOT-1', category: 'blocked_road', urgency: 'medium', summary: 'Tree and mud blocking the Kota to Saligrama road', location: place('Kota', 'Brahmavar', 13.5196, 74.7024, 'Kota junction'), assistanceNeeds: ['transport'], reportedImpacts: { peopleAffected: 0, reportedInjuries: 0, vulnerablePeople: 0, peopleTrapped: 0 } },
  { key: 'MLP-1', category: 'flooding', urgency: 'critical', summary: 'Fishermen families stranded by rising water at Malpe harbour colony', location: place('Malpe', 'Udupi', 13.3502, 74.7033, 'Malpe harbour colony'), assistanceNeeds: ['rescue', 'evacuation'], reportedImpacts: { peopleAffected: 18, reportedInjuries: 2, vulnerablePeople: 6, peopleTrapped: 10 } },
  { key: 'MLP-2', category: 'flooding', urgency: 'high', summary: 'Families stranded at Malpe harbour colony, water still rising', location: place('Malpe', 'Udupi', 13.3515, 74.7041, 'Malpe colony road'), assistanceNeeds: ['rescue'], reportedImpacts: { peopleAffected: 18, reportedInjuries: 2, vulnerablePeople: 6, peopleTrapped: 10 } },
  { key: 'KMN-1', category: 'shelter_required', urgency: 'medium', summary: 'Kemmannu island households asking to move to a shelter', location: place('Kemmannu', 'Udupi', 13.3631, 74.7194, 'Kemmannu island'), assistanceNeeds: ['shelter', 'evacuation'], reportedImpacts: { peopleAffected: 14, reportedInjuries: 0, vulnerablePeople: 4, peopleTrapped: 0 } },
] as const

export interface ReplayResult extends ScenarioResult {
  reportsByKey: Record<string, string>
  unitsByKey: Record<string, string>
}

export async function seedUdupiFloodReplay(db: AgentDb, ownerId: string): Promise<ReplayResult> {
  const runId = await db.rpc<string>('sim_start_run', { p_scenario: UDUPI_REPLAY_SCENARIO, p_started_by: ownerId })
  const unitsByKey: Record<string, string> = {}
  for (const { key, ...unit } of UDUPI_REPLAY_UNITS) {
    unitsByKey[key] = await db.rpc<string>('sim_create_unit', { p_run_id: runId, p_unit: unit })
  }
  const observations = [
    await db.rpc<string>('niriksha_record_observation', {
      p_source: 'Replay: Sita river gauge at Brahmavar',
      p_district: 'Udupi',
      p_latitude: 13.43,
      p_longitude: 74.75,
      p_observed_at: new Date().toISOString(),
      p_metrics: { precipitation_mm: 28, precipitation_24h_mm: 210, wind_speed_kmh: 44, river_level_m: 7.6, river_danger_level_m: 7 },
      p_simulation_run_id: runId,
    }),
  ]
  const reportsByKey: Record<string, string> = {}
  for (const { key, ...report } of UDUPI_REPLAY_REPORTS) {
    reportsByKey[key] = await db.rpc<string>('sim_create_incident', { p_run_id: runId, p_owner_id: ownerId, p_report: report })
  }
  return { runId, units: Object.values(unitsByKey), incidents: Object.values(reportsByKey), observations, reportsByKey, unitsByKey }
}

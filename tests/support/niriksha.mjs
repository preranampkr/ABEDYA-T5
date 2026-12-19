// Helpers for the NIRIKSHA consolidation tests. Reports are created in their own
// simulation run (so tests never see each other's reports) and placed exactly:
// a distance north of a base point and a number of hours in the past.
import assert from 'node:assert/strict'

export const BASE = { latitude: 13.43, longitude: 74.74 }
export const KM_PER_DEGREE_LAT = (2 * Math.PI * 6371) / 360

export function niriksha(t) {
  const service = (name, args) => t.rpc(null, name, args, 'service_role')

  async function run(scenario = 'NIRIKSHA test') {
    const owner = await t.createUser({ role: 'admin', displayName: 'Test Admin' })
    const { data, error } = await service('sim_start_run', { p_scenario: scenario, p_started_by: owner })
    assert.equal(error, null)
    return data
  }

  /** Creates a simulated report kmNorth of BASE (null: no coordinates) and hoursAgo old. */
  async function report(runId, owner, {
    kmNorth = 0, coordinates = true, hoursAgo = 0, category = 'flooding', urgency = 'high',
    summary = 'Temple school roof boat', details = 'Simulated incident; not a real emergency.',
    locality = 'Brahmavar', taluk = 'Brahmavar', district = 'Udupi', assistanceNeeds = ['rescue'],
  } = {}) {
    const location = { label: `${locality} test point`, locality, taluk, district }
    if (coordinates) {
      location.latitude = BASE.latitude + kmNorth / KM_PER_DEGREE_LAT
      location.longitude = BASE.longitude
    }
    const { data, error } = await service('sim_create_incident', {
      p_run_id: runId, p_owner_id: owner,
      p_report: { category, urgency, summary, details, location, assistanceNeeds,
        reportedImpacts: { peopleAffected: 2, reportedInjuries: 0, vulnerablePeople: 0, peopleTrapped: 0 } },
    })
    assert.equal(error, null, error?.message)
    if (hoursAgo) {
      await t.query(`update public.sanket_reports set created_at = now() - make_interval(secs => $2) where id = $1`,
        [data, Math.round(hoursAgo * 3600)])
    }
    return data
  }

  const score = async (a, b) => (await t.query('select public.niriksha_score_pair($1, $2) as s', [a, b]))[0].s
  const match = async (id) => (await t.query('select public.niriksha_match_report($1) as m', [id]))[0].m

  /** Consolidates as NIRIKSHA would: plan with the current match, then execute (re-checked under locks). */
  async function consolidate(id) {
    const plan = await match(id)
    const [{ r }] = await t.query(
      `select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, $2, $3) as r`,
      [id, plan.decision, plan.incidentId ?? null])
    return r
  }

  async function membership(id) {
    return (await t.query(
      `select id::int, incident_id, role, cause from public.niriksha_incident_reports where report_id = $1 and ended_at is null`, [id]))[0] ?? null
  }

  return { service, run, report, score, match, consolidate, membership }
}

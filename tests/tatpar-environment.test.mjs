// TATPAR environmental risk (medha-rules-v6, 20270116000100): an observed high or severe reading near a
// report adds one explained factor; severe with people asking to leave sets a high floor. Far, old,
// model-estimate, other-dataset and no-GPS readings never add points; safe households and place-only
// reports are not raised. When risk is recorded, TATPAR proposes reassessing nearby open reports, but
// only those whose priority would change, at most 20 per reading.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { MAX_RISK_REASSESSMENTS } from '../worker/agents/tatpar.ts'

const KM = (2 * Math.PI * 6371) / 360
let t, victim
before(async () => {
  t = await createTestDb()
  victim = await t.createUser()
})
after(async () => t?.db.close())

const agentDb = {
  async rpc(name, args) {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  },
}
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'env-worker', agents: ['NIRIKSHA', 'TATPAR'], log: () => {} })

// Each test uses its own spot, about 55 km apart, so readings never reach another test's reports.
let spot = 0
const nextSpot = () => ({ lat: 10.5 + (spot++) * 0.5, lon: 76.6 })

let k = 0
async function report(at, extra = {}) {
  k += 1
  const { gps = true, ...rest } = extra
  return t.createReport(victim, {
    reportType: 'assistance', urgency: 'medium', assistanceNeeds: ['evacuation'], summary: 'Family by the river wants to move to the camp',
    details: 'Water is in the yard.', reportedImpacts: { peopleAffected: 4 },
    location: { label: 'Test', locality: `Env ${k}`, taluk: 'Test', district: 'Udupi', latitude: gps ? at.lat : null, longitude: gps ? at.lon : null },
    ...rest,
  })
}

/** Records a reading `km` north of the spot and lets NIRIKSHA score it. Returns the risk id. */
async function risk(at, { level = 'severe', km = 1, kind = 'observed', ageH = 0, simulationRunId = null } = {}) {
  k += 1
  const rain = level === 'severe' || kind === 'model_estimate' ? 100 : 25
  const metrics = kind === 'observed'
    ? { place: `Gauge ${k}`, precipitation_24h_mm: rain, river_level_m: 9.2, river_danger_level_m: 9.0 }
    : { place: `Grid ${k}`, precipitation_24h_mm: rain }
  const { error } = await t.rpc(null, 'env_record_observation', { p_observation: {
    kind, source: kind === 'observed' ? 'River gauge (test)' : 'Rain model (test)', sourceId: 'env-test', district: 'Udupi',
    latitude: at.lat + km / KM, longitude: at.lon, sourceTime: new Date(Date.now() - 10 * 60000).toISOString(),
    confidence: 0.9, dedupeKey: `env-test-${k}`, metrics, attribution: 'Test data', simulationRunId } }, 'service_role')
  assert.equal(error, null, error?.message)
  await worker()
  const [row] = await t.query(`select ra.id, ra.level from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
    where o.dedupe_key = $1`, [`env-test-${k}`])
  assert.equal(row?.level, level === 'moderate' ? 'moderate' : level)
  if (ageH) {
    await t.query(`update public.niriksha_risk_assessments set assessed_at = now() - make_interval(hours => $2) where id = $1`, [row.id, ageH])
    await t.query(`update public.niriksha_observations set observed_at = now() - make_interval(hours => $2) where dedupe_key = $1`, [`env-test-${k}`, ageH])
  }
  return row.id
}

const calc = async (id) => (await t.query('select public.medha_calculate_priority($1) as a', [id]))[0].a
const factor = (a, key) => a.factors.find((f) => f.key === key)

test('severe observed risk nearby is quoted, adds points and sets a high floor for people asking to leave', async () => {
  const at = nextSpot()
  await risk(at, { km: 1.2 })
  const a = await calc(await report(at))
  assert.equal(a.algorithmVersion, 'medha-rules-v6')
  const f = factor(a, 'environmental-risk')
  assert.equal(f.points, 3)
  assert.equal(f.label, 'Severe river and rain risk 1.2 km away')
  assert.match(f.explanation, /^NIRIKSHA scored Gauge \d+ \(River gauge \(test\)\) severe \d+ min ago, 1\.2 km from this report \(observed, not a forecast\)\. It can raise the priority; it never sends a team on its own\.$/)
  assert.equal(a.priority, 'high')
  assert.match(factor(a, 'environmental-floor').explanation, /^Raised from medium \(score 9\) to high because people asked for evacuation with severe observed river and rain risk 1\.2 km away/)
})

test('high risk adds 2 points and no floor; a critical report is never lowered', async () => {
  const at = nextSpot()
  await risk(at, { level: 'high', km: 2 })
  const a = await calc(await report(at, { assistanceNeeds: ['shelter'], summary: 'Family near the river needs a tarpaulin', details: 'Roof leaking.' }))
  assert.equal(factor(a, 'environmental-risk').points, 2)
  assert.equal(factor(a, 'environmental-floor'), undefined)
  const c = await calc(await report(at, { reportType: 'sos', urgency: 'critical', assistanceNeeds: ['rescue'], summary: 'Four of us trapped on the roof, water rising', reportedImpacts: { peopleTrapped: 4 } }))
  assert.equal(c.priority, 'critical')
})

test('far, old, model-estimate and other-dataset readings add no points', async () => {
  for (const [name, opts] of [['12 km away', { km: 12 }], ['8 hours old', { ageH: 8 }], ['a simulation run', { simulationRunId: await niriksha(t).run('Env test') }]]) {
    const at = nextSpot()
    await risk(at, opts)
    const a = await calc(await report(at))
    assert.equal(a.factors.filter((f) => f.source === 'environment' && f.points !== 0).length, 0, name)
    assert.equal(a.priority, 'medium', name)
  }
  const at = nextSpot()
  await risk(at, { level: 'moderate', kind: 'model_estimate', km: 1 })
  const a = await calc(await report(at))
  const ctx = factor(a, 'environmental-risk-context')
  assert.equal(ctx.points, 0)
  assert.match(ctx.explanation, /A model estimate for Grid \d+ 1(\.0)? km away is moderate\. Model estimates and forecasts are context only and never change the score\./)
})

test('a report without GPS sees district risk as context only and is asked to confirm the place', async () => {
  const at = nextSpot()
  await risk(at, { km: 0.5 })
  const a = await calc(await report(at, { gps: false }))
  const ctx = factor(a, 'environmental-risk-context')
  assert.equal(ctx.points, 0)
  assert.match(ctx.explanation, /has no GPS, so its distance is unknown and it does not count\. Confirm where the people are\./)
})

test('a safe household and a place-only report are shown the risk but not raised', async () => {
  const at = nextSpot()
  await risk(at, { km: 0.5 })
  for (const [extra, why] of [
    [{ assistanceNeeds: ['shelter'], summary: 'We are all safe on the first floor', details: 'The river is very high.' }, 'the report says everyone is safe'],
    [{ assistanceNeeds: ['shelter'], summary: 'Need a tarpaulin later', details: 'Everyone is fine.' }, 'the report says everyone is safe'],
    [{ reportType: 'incident', urgency: 'low', assistanceNeeds: [], category: 'waterlogging', summary: 'River water over the footpath near the ghat', details: 'Just reporting.', reportedImpacts: {} }, 'the report describes a place, not people who need help'],
  ]) {
    const a = await calc(await report(at, extra))
    const f = factor(a, 'environmental-risk')
    assert.equal(f.points, 0, extra.summary)
    assert.match(f.explanation, new RegExp(`Not counted: ${why}\\.$`), extra.summary)
    assert.equal(factor(a, 'environmental-floor'), undefined)
  }
})

test('recording risk proposes reassessment only of nearby reports whose priority would change', async () => {
  // Automatic cap so NIRIKSHA records the risk; dispatch still needs a person under its own policy.
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  const at = nextSpot()
  const family = await report(at)
  const safe = await report(at, { assistanceNeeds: ['shelter'], summary: 'We are all safe upstairs', details: 'Water downstairs.' })
  const tarp = await report(at, { assistanceNeeds: ['shelter'], summary: 'Need a tarpaulin', details: 'Roof leaking.' })
  const far = await report({ lat: at.lat + 0.08, lon: at.lon })
  await worker()
  for (const id of [family, safe, tarp, far]) await t.query('select public.medha_assess_core($1)', [id])
  const riskId = await risk(at, { km: 0.4 })
  const props = await t.query(`select target_id, status, args, rationale from public.agent_actions
    where action_type = 'tatpar.assess_incident' and args ->> 'riskId' = $1 order by target_id`, [riskId])
  assert.deepEqual(props.map((p) => p.target_id), [family], 'only the report whose priority changes')
  assert.match(props[0].rationale, /severe, observed, 0\.4 km from .*would change from medium \(score 6\) to high \(score 9\)\. Evidence: \+ Severe river and rain risk 0\.4 km away \(\+3\).*dispatch still needs a person/)
  // Nothing was dispatched.
  assert.equal((await t.query(`select count(*)::int as n from public.sena_dispatch_orders where incident_id = any($1)`, [[family, safe, tarp, far]]))[0].n, 0)
})

test(`at most ${MAX_RISK_REASSESSMENTS} reassessments per reading, nearest first`, async () => {
  const at = nextSpot()
  const ids = []
  for (let i = 0; i < MAX_RISK_REASSESSMENTS + 3; i++) {
    const id = await report({ lat: at.lat + (i * 0.1) / KM, lon: at.lon })
    await t.query('select public.medha_assess_core($1)', [id])
    ids.push(id)
  }
  await worker()
  const riskId = await risk(at, { km: 0 })
  const props = await t.query(`select target_id, (args ->> 'distanceKm')::numeric as km from public.agent_actions
    where action_type = 'tatpar.assess_incident' and args ->> 'riskId' = $1`, [riskId])
  assert.equal(props.length, MAX_RISK_REASSESSMENTS)
  assert.ok(Math.max(...props.map((p) => Number(p.km))) <= 2, 'the nearest ones')
})

test('the nearby-reports lookup is for the worker only', async () => {
  const [{ id }] = await t.query('select id from public.niriksha_risk_assessments limit 1')
  assert.ok((await t.rpc(victim, 'agent_reports_near_risk', { p_risk_id: id })).error)
  assert.ok((await t.rpc(null, 'agent_reports_near_risk', { p_risk_id: id })).error)
  assert.equal((await t.rpc(null, 'agent_reports_near_risk', { p_risk_id: id }, 'service_role')).error, null)
})

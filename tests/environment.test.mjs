// Environmental intelligence: feed parsing, validation, de-duplication, staleness, dataset
// isolation, failure isolation, and how NIRIKSHA, TATPAR, RAKSHA and SANDESH use it.
// Recorded responses and local PGlite only; no network.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { parseGlofas, parseOpenMeteo, parseStac, runEnvironmentFeeds, RAIN_POINTS, RIVER_POINTS } from '../worker/feeds/environment.ts'
import { describeEnvironment, isStale, scoreEnvironment } from '../packages/environment/index.ts'

let t
let admin
let citizen
let n = 0
const key = (p) => `${p}-${++n}`
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString()
const hourly = (start, count, value) => ({
  time: Array.from({ length: count }, (_, i) => new Date(Date.parse(start.endsWith('Z') ? start : `${start}Z`) + i * 3600_000).toISOString().slice(0, 16)),
  precipitation: Array.from({ length: count }, () => value),
})

function agentDb() {
  return {
    async rpc(name, args) {
      const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}` : v]))
      const { data, error } = await t.rpc(null, name, converted, 'service_role')
      if (error) throw new Error(`${name}: ${error.message}`)
      return data
    },
  }
}
const worker = async () => {
  const r = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'env-worker', log: () => {} })
  const failed = await t.query(`select agent, last_error from public.agent_tasks where status in ('dead', 'pending') and last_error is not null`)
  assert.equal(r?.failed ?? 0, 0, `no agent task failed: ${JSON.stringify(failed)}`)
}
const record = (o) => t.rpc(null, 'env_record_observation', { p_observation: o }, 'service_role')
const obs = (extra = {}) => ({
  kind: 'model_estimate', source: 'Open-Meteo model estimate, Test', sourceId: 'open-meteo', district: 'Udupi',
  latitude: 13.43, longitude: 74.74, sourceTime: hoursAgo(0.5), confidence: 0.5, dedupeKey: key('k'),
  metrics: { place: 'Test', precipitation_mm: 4, precipitation_24h_mm: 150 }, attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)', ...extra,
})

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  citizen = await t.createUser({ displayName: 'Citizen' })
})
after(async () => t?.db.close())

test('Open-Meteo: model estimate and forecast per point, kept apart, keyed by model hour', () => {
  const now = '2026-12-20T10:15'
  const loc = { current: { time: now, precipitation: 3.2 }, hourly: hourly('2026-12-19T11:00', 48, 2) }
  const out = parseOpenMeteo(RAIN_POINTS.map(() => loc), RAIN_POINTS)
  assert.equal(out.length, RAIN_POINTS.length * 2)
  const [model, forecast] = out
  assert.equal(model.kind, 'model_estimate')
  assert.equal(model.metrics.precipitation_24h_mm, 48, '24 past hours (11:00 yesterday to 10:00 today) at 2 mm')
  assert.equal(model.sourceTime, '2026-12-20T10:15:00.000Z')
  assert.equal(model.dedupeKey, `open-meteo:model:${RAIN_POINTS[0].latitude},${RAIN_POINTS[0].longitude}:2026-12-20T10`)
  assert.equal(forecast.kind, 'forecast')
  assert.equal(forecast.metrics.precipitation_next_24h_mm, 48, 'the next 24 hours are the forecast')
  assert.ok(Date.parse(forecast.validUntil) > Date.parse(forecast.sourceTime))
  assert.throws(() => parseOpenMeteo([loc], RAIN_POINTS), /1 locations for 7 points/)
  assert.throws(() => parseOpenMeteo(RAIN_POINTS.map(() => ({ current: { time: now } })), RAIN_POINTS), /incomplete/)
})

test('GloFAS: discharge against its 30-day median, forecast peak; missing data is refused', () => {
  const time = Array.from({ length: 38 }, (_, i) => new Date(Date.UTC(2026, 10, 20 + i)).toISOString().slice(0, 10))
  const q = time.map((d, i) => (i < 30 ? 10 : i === 30 ? 45 : 60))
  const out = parseGlofas(RIVER_POINTS.map(() => ({ daily: { time, river_discharge: q } })), RIVER_POINTS, time[30])
  assert.equal(out[0].metrics.discharge_ratio, 4.5)
  assert.equal(out[0].kind, 'model_estimate')
  assert.equal(out[1].kind, 'forecast')
  assert.equal(out[1].metrics.peak_discharge_next_7d_m3s, 60)
  assert.throws(() => parseGlofas(RIVER_POINTS.map(() => ({ daily: { time, river_discharge: q } })), RIVER_POINTS, '2030-01-01'), /no value/)
})

test('Sentinel catalogues: scene passes only, credited, never called a flood map or weather radar', () => {
  const out = parseStac({ features: [{ id: 'S1D_IW_GRDH_X', bbox: [74.1, 12.9, 76.2, 14.8], properties: { datetime: '2026-12-13T00:47:38Z' } }, { id: 'broken' }] }, 'Sentinel-1', 'sentinel-1')
  assert.equal(out.length, 1, 'items without a time are skipped')
  assert.equal(out[0].kind, 'satellite_pass')
  assert.equal(out[0].metrics.floodMapping, 'not_implemented')
  assert.match(out[0].metrics.note, /Not weather radar/)
  assert.equal(out[0].attribution, 'Copernicus Sentinel data 2026')
})

test('scoring: heavy model rainfall is an indicator capped at moderate; forecasts and kinds are labelled', () => {
  const heavy = scoreEnvironment({ precipitation_24h_mm: 300, precipitation_mm: 30 }, 'model_estimate')
  assert.equal(heavy.level, 'moderate')
  assert.ok(heavy.reasons.some((r) => /not evidence of flooding/.test(r)))
  assert.equal(scoreEnvironment({ river_level_m: 7.4, river_danger_level_m: 7, precipitation_24h_mm: 150 }, 'observed').level, 'severe', 'observed data is not capped')
  assert.equal(scoreEnvironment({ river_level_m: 9, river_danger_level_m: 7 }, 'model_estimate').level, 'low', 'river levels count only when observed')
  const d = describeEnvironment({ observed: [], modelEstimates: [{ id: 'a', kind: 'model_estimate', source: 'Open-Meteo', sourceId: 'open-meteo', sourceTime: hoursAgo(1), ageMinutes: 60, distanceKm: 2, metrics: { precipitation_24h_mm: 120 } }],
    forecasts: [{ id: 'b', kind: 'forecast', source: 'Open-Meteo forecast', sourceId: 'open-meteo-forecast', sourceTime: hoursAgo(1), metrics: { precipitation_next_24h_mm: 80 } }], satellitePasses: [] })
  assert.match(d.lines[0], /^Model estimate \(not measured\): 120 mm/)
  assert.match(d.lines[1], /^Forecast: 80 mm .* a prediction, not a condition/)
  assert.equal(d.influencesScore, false)
  assert.equal(describeEnvironment(null).note, 'Environmental data unavailable.')
  assert.equal(isStale('open-meteo', hoursAgo(4), Date.now()), true)
  assert.equal(isStale('sentinel-1', hoursAgo(24 * 7), Date.now()), false)
})

test('recording validates kind, place, time, confidence and dataset, and refuses non-service callers', async () => {
  const bad = [
    [{ kind: 'rumour' }, /kind must be/],
    [{ dedupeKey: '' }, /dedupeKey is required/],
    [{ latitude: 51.5, longitude: -0.1 }, /within India/],
    [{ latitude: 'x' }, /valid values/],
    [{ sourceTime: new Date(Date.now() + 5 * 3600_000).toISOString() }, /cannot be from the future/],
    [{ kind: 'forecast' }, /validUntil after/],
    [{ confidence: 1.5 }, /confidence must be between/],
    [{ metrics: [] }, /metrics must be an object/],
    [{ simulationRunId: '00000000-0000-0000-0000-000000000000' }, /not running/],
  ]
  for (const [extra, message] of bad) assert.match((await record(obs(extra))).error?.message ?? '', message)
  for (const role of ['anon', 'authenticated']) {
    assert.ok((await t.rpc(admin, 'env_record_observation', { p_observation: obs() }, role)).error, `${role} cannot record`)
    assert.ok((await t.rpc(admin, 'env_context_near', { p_latitude: 13.4, p_longitude: 74.7, p_radius_km: 15, p_hours: 6, p_simulation_run_id: null }, role)).error)
  }
})

test('duplicates are stored once; the context keeps datasets apart and drops stale data', async () => {
  const o = obs({ latitude: 12.9, longitude: 74.85 })
  const first = (await record(o)).data
  const again = (await record(o)).data
  assert.deepEqual([first.duplicate, again.duplicate, again.id], [false, true, first.id])
  assert.equal((await t.query('select count(*)::int n from public.niriksha_observations where dedupe_key = $1', [o.dedupeKey]))[0].n, 1)

  const run = (await t.rpc(null, 'sim_start_run', { p_scenario: 'env isolation', p_started_by: admin }, 'service_role')).data
  await record(obs({ latitude: 12.9, longitude: 74.85, simulationRunId: run, metrics: { precipitation_24h_mm: 999 } }))
  await record(obs({ latitude: 12.9, longitude: 74.85, sourceTime: hoursAgo(9), metrics: { precipitation_24h_mm: 777 } }))
  const ctx = async (runId) => (await t.rpc(null, 'env_context_near', { p_latitude: 12.9, p_longitude: 74.85, p_radius_km: 15, p_hours: 6, p_simulation_run_id: runId }, 'service_role')).data
  const live = await ctx(null)
  assert.deepEqual(live.modelEstimates.map((x) => x.metrics.precipitation_24h_mm), [150], 'live only, and the 9-hour-old estimate is stale')
  assert.deepEqual((await ctx(run)).modelEstimates.map((x) => x.metrics.precipitation_24h_mm), [999], 'the simulation sees only its own data')
  assert.deepEqual((await ctx(null)).observed, [])
})

test('feeds: one failing source never stops the others; repeat runs store nothing twice; radar is not faked', async () => {
  const loc = { current: { time: new Date().toISOString().slice(0, 16), precipitation: 0 }, hourly: hourly(new Date(Date.now() - 23 * 3600_000).toISOString().slice(0, 13) + ':00', 48, 0.5) }
  const fakeFetch = async (url) => {
    const u = String(url)
    const json = (body) => ({ ok: true, status: 200, json: async () => body })
    if (u.includes('flood-api')) throw new Error('network down')
    if (u.includes('api.open-meteo.com')) return json(RAIN_POINTS.map(() => loc))
    if (u.includes('dataspace.copernicus')) return json({ features: [{ id: 'S1-TEST', bbox: [74.1, 12.9, 76.2, 14.8], properties: { datetime: hoursAgo(48) } }] })
    if (u.includes('earth-search')) return { ok: false, status: 503, json: async () => ({}) }
    if (u.includes('cmr.earthdata')) return json({ feed: { entry: [{ time_start: hoursAgo(6) }] } })
    throw new Error(`unexpected ${u}`)
  }
  const r1 = await runEnvironmentFeeds(agentDb(), fakeFetch)
  assert.deepEqual(r1.failed.sort(), ['glofas', 'sentinel-2'])
  assert.equal(r1.recorded, RAIN_POINTS.length * 2 + 1)
  const r2 = await runEnvironmentFeeds(agentDb(), fakeFetch)
  assert.equal(r2.recorded, 0)
  assert.equal(r2.duplicates, RAIN_POINTS.length * 2 + 1)
  const status = Object.fromEntries((await t.query('select source_id, state, message from public.env_source_status')).map((s) => [s.source_id, s]))
  assert.equal(status['open-meteo'].state, 'available')
  assert.equal(status.glofas.state, 'unavailable')
  assert.match(status.glofas.message, /network down/)
  assert.equal(status['sentinel-2'].state, 'unavailable')
  assert.equal(status['gpm-imerg'].state, 'requires_credentials')
  assert.equal(status['weather-radar'].state, 'not_implemented')
  const allDown = await runEnvironmentFeeds(agentDb(), async () => { throw new Error('offline') })
  assert.equal(allDown.recorded, 0, 'never throws, even with every source down')
})

test('agents: rain is an indicator and an advisory draft for a person; context is explained, never decisive; nothing is dispatched', async () => {
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  await t.query(`delete from public.agent_tasks`) // only this test's work below
  const unit = await t.createUnit({ name: 'Boat Env' })
  await t.query(`update public.sena_response_units set current_location = '{"latitude": 13.55, "longitude": 74.85}', capabilities = '{water_rescue,evacuation}' where id = $1`, [unit])
  const ordersBefore = (await t.query('select count(*)::int n from public.sena_dispatch_orders'))[0].n

  const at = { latitude: 13.55, longitude: 74.85 }
  const rain = (await record(obs({ ...at, metrics: { place: 'Brahmavar', precipitation_mm: 12, precipitation_24h_mm: 160 } }))).data
  await record(obs({ ...at, kind: 'forecast', sourceId: 'open-meteo-forecast', validUntil: new Date(Date.now() + 24 * 3600_000).toISOString(), metrics: { place: 'Brahmavar', precipitation_next_24h_mm: 90 } }))
  const forecastOnly = (await record(obs({ kind: 'forecast', latitude: 15.2, longitude: 74.1, validUntil: new Date(Date.now() + 86400_000).toISOString(), metrics: { precipitation_next_24h_mm: 400 } }))).data
  await worker()
  const [risk] = await t.query('select * from public.niriksha_risk_assessments where observation_id = $1', [rain.id])
  assert.equal(risk.level, 'moderate', 'heavy model rain is never more than an indicator')
  assert.equal(risk.algorithm_version, 'niriksha-env-2')
  assert.equal((await t.query('select count(*)::int n from public.niriksha_risk_assessments where observation_id = $1', [forecastOnly.id]))[0].n, 0, 'forecasts create no risk')
  const [advisory] = await t.query(`select * from public.agent_actions where action_type = 'sandesh.rain_advisory' and target_id = $1`, [risk.id])
  assert.equal(advisory.status, 'escalated', 'a draft for a person, even with the automatic cap')
  assert.match(advisory.args.body, /model estimates .* not a measurement, and no flooding has been confirmed/)
  assert.match(advisory.args.body, /Forecast \(a prediction\): about 90 mm/)
  assert.equal((await t.query(`select count(*)::int n from public.agent_actions where action_type = 'sandesh.public_alert' and target_id = $1`, [risk.id]))[0].n, 0)
  assert.equal((await t.query(`select count(*)::int n from public.sandesh_messages where audience = 'public'`))[0].n, 0, 'nothing is published')
  assert.equal((await t.query('select count(*)::int n from public.sena_dispatch_orders'))[0].n, ordersBefore, 'environmental data alone dispatches nothing')

  // A citizen report nearby: the context is attached and explained, the report itself is untouched.
  const sub = (await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: key('report-env'), p_simulation_run_id: null, p_report: {
    reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary: 'Water entering houses near the bus stand',
    details: 'Knee deep water.', location: { label: 'Ward', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.551, longitude: 74.851 },
    reportedImpacts: { peopleTrapped: 2 }, reporter: { name: 'R', phone: '+919800000099', contactPreference: 'phone' } } })).data
  assert.equal(sub.ok, true, JSON.stringify(sub))
  const reportBefore = (await t.query('select summary, details, urgency, category from public.sanket_reports where id = $1', [sub.reportId]))[0]
  await worker()
  const [consolidate] = await t.query(`select args, rationale from public.agent_actions where action_type = 'niriksha.consolidate_report' and target_id = $1`, [sub.reportId])
  assert.match(consolidate.rationale, /Environment \(context only\): Model estimate \(not measured\): 160 mm/)
  assert.match(consolidate.rationale, /Forecast: 90 mm/)
  assert.equal(consolidate.args.environment.influencesScore, false)
  assert.equal(consolidate.args.decision, 'new', 'the environment does not decide grouping')
  const [assess] = await t.query(`select args, rationale from public.agent_actions where action_type = 'tatpar.assess_incident' and target_id = $1 order by created_at limit 1`, [sub.reportId])
  assert.match(assess.rationale, /never change the score/)
  assert.deepEqual((await t.query('select summary, details, urgency, category from public.sanket_reports where id = $1', [sub.reportId]))[0], reportBefore, 'the citizen report is never overwritten')

  await t.moveReportToReview(admin, sub.reportId)
  await t.verifyReport(admin, sub.reportId)
  await worker()
  const [dispatch] = await t.query(`select status, args, rationale from public.agent_actions where action_type = 'raksha.dispatch_unit' and target_id = $1`, [sub.reportId])
  assert.equal(dispatch.status, 'awaiting_approval', 'dispatch still needs a person')
  assert.match(dispatch.rationale, /the unit choice does not use it/)
  assert.ok(dispatch.args.environment.lines.length > 0)
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})

test('screen model: newest per place, stale flagged, kinds kept apart, source warnings explained', async () => {
  const { buildEnvironment } = await import('../src/features/ops/environment.ts')
  const now = Date.now()
  const row = (id, kind, sourceId, hours, metrics, extra = {}) => ({ id, kind, source_id: sourceId, source: sourceId, district: 'Udupi', latitude: 13.43, longitude: 74.74,
    observed_at: hoursAgo(hours), source_time: hoursAgo(hours), metrics, simulation_run_id: null, confidence: 0.5, attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)', ...extra })
  const rows = [
    row('old', 'model_estimate', 'open-meteo', 5, { place: 'Brahmavar', precipitation_24h_mm: 10 }),
    row('new', 'model_estimate', 'open-meteo', 0.5, { place: 'Brahmavar', precipitation_24h_mm: 80, precipitation_mm: 6 }),
    row('fc', 'forecast', 'open-meteo-forecast', 0.5, { place: 'Brahmavar', precipitation_next_24h_mm: 40 }),
    row('stale', 'model_estimate', 'open-meteo', 6, { place: 'Hebri', precipitation_24h_mm: 300 }, { latitude: 13.46, longitude: 75.01 }),
    row('sim', 'model_estimate', 'open-meteo', 0.5, { place: 'Sim', precipitation_24h_mm: 5 }, { simulation_run_id: 'run-1', latitude: 13.0, longitude: 74.9 }),
    row('s1', 'satellite_pass', 'sentinel-1', 72, { mission: 'Sentinel-1', sceneId: 'S1' }, { area: { bbox: [74, 13, 75, 14] }, attribution: 'Copernicus Sentinel data 2026' }),
  ]
  const risks = [{ id: 'k', observation_id: 'new', district: 'Udupi', level: 'moderate', score: 32, reasons: [], algorithm_version: 'niriksha-env-2', simulation_run_id: null, assessed_at: hoursAgo(0.4) }]
  const sources = [
    { source_id: 'glofas', label: 'GloFAS', state: 'unavailable', checked_at: hoursAgo(0.2), last_success_at: null, latest_data_time: null, message: 'HTTP 503', attribution: null, licence: null, requires: null },
    { source_id: 'open-meteo', label: 'Open-Meteo', state: 'available', checked_at: hoursAgo(5), last_success_at: hoursAgo(5), latest_data_time: hoursAgo(5), message: null, attribution: null, licence: null, requires: null },
  ]
  const e = buildEnvironment(rows, risks, sources, now)
  const brahmavar = e.places.find((p) => p.place === 'Brahmavar')
  assert.deepEqual([brahmavar.rain24h, brahmavar.forecast24h, brahmavar.stale, brahmavar.indicator.level], [80, 40, false, 'moderate'])
  assert.equal(e.places.find((p) => p.place === 'Hebri').stale, true)
  assert.equal(e.heaviest.place, 'Brahmavar', 'stale data is never the headline')
  assert.equal(e.places.find((p) => p.place === 'Sim').simulated, true)
  assert.equal(e.passes[0].id, 's1')
  assert.deepEqual(e.observed, [])
  assert.match(e.sources.find((s) => s.source_id === 'glofas').warning, /Unavailable: HTTP 503/)
  assert.match(e.sources.find((s) => s.source_id === 'open-meteo').warning, /is the worker running/)
  assert.ok(e.attributions.includes('Copernicus Sentinel data 2026'))
})

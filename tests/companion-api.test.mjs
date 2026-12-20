// Companion API over the real handlers and PGlite: Idempotency-Key handling, HTTP
// status mapping, role separation, and the Race & Dedup Check end to end.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createCompanionHandler } from '../api/companion/index.ts'
import { createSenaHandler } from '../api/sena/index.ts'
import { createAgentsHandler } from '../api/agents/index.ts'
import { runRaceCheck } from '../src/features/companion/raceCheck.ts'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let admin
let helper
let victim
let anon
let helper2

const KUNDAPURA = { label: 'Bus stand', locality: 'Kundapura', taluk: 'Kundapura', district: 'Udupi', latitude: 13.6269, longitude: 74.6899 }
const report = (overrides = {}) => ({
  reportType: 'sos', category: 'flooding', urgency: 'high', location: KUNDAPURA, assistanceNeeds: ['rescue'],
  summary: 'Water in the house', details: 'Ground floor flooded.', reporter: { name: 'Asha', phone: '+919000000002', contactPreference: 'phone' },
  ...overrides,
})

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'API Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'API Helper' })
  victim = await t.createUser({ role: 'victim', displayName: 'API Citizen' })
  anon = await t.createUser({ anonymous: true })
  helper2 = await t.createUser({ role: 'helper', displayName: 'API Helper Two' })
})
after(async () => t?.db.close())

const ROLE = () => ({ [admin]: 'admin', [helper]: 'helper', [victim]: 'victim', [anon]: 'victim', [helper2]: 'helper' })
const serviceDb = { rpc: (name, args) => t.rpc(null, name, args, 'service_role') }

function context(userId) {
  return async (_req, res, allowed) => {
    const role = ROLE()[userId]
    if (allowed && !allowed.includes(role)) {
      res.statusCode = 403
      res.end(JSON.stringify({ error: 'Insufficient permissions' }))
      return null
    }
    return { userId, role, displayName: role, db: t.clientFor(userId), adminDb: serviceDb }
  }
}

function makeReq(method, url, headers, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: 'abhedya.test', authorization: 'Bearer test', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) }
  if (body !== undefined) req.body = body
  return req
}
function makeRes() {
  let raw = ''
  const headers = {}
  return {
    statusCode: 200, headers,
    setHeader(k, v) { headers[k.toLowerCase()] = String(v) },
    end(chunk) { if (chunk) raw += String(chunk) },
    json() { return JSON.parse(raw || '{}') },
  }
}

/** A fetch-like transport that routes to the real handlers as one user. */
function transport(userId) {
  const handlers = {
    '/api/companion': createCompanionHandler(context(userId)),
    '/api/sena': createSenaHandler(context(userId)),
    '/api/agents': createAgentsHandler(context(userId)),
  }
  return async (path, init) => {
    const [base] = path.split('?')
    const res = makeRes()
    await handlers[base](makeReq(init.method, path, init.headers ?? {}, init.body ? JSON.parse(init.body) : undefined), res)
    return { status: res.statusCode, body: res.json(), headers: res.headers }
  }
}
const post = (userId, path, body, key) => transport(userId)(path, { method: 'POST', headers: key ? { 'Idempotency-Key': key } : {}, body: JSON.stringify(body) })
const get = (userId, path) => transport(userId)(path, { method: 'GET', headers: {} })

test('reports need an Idempotency-Key; replays are 200 and a changed payload is 409', async () => {
  const missing = await post(victim, '/api/companion', { action: 'report', report: report() })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.code, 'idempotency_key_required')
  const bad = await post(victim, '/api/companion', { action: 'report', report: report() }, 'short')
  assert.equal(bad.body.code, 'invalid_idempotency_key')

  const created = await post(victim, '/api/companion', { action: 'report', report: report() }, 'api-report-0001')
  assert.equal(created.status, 201)
  assert.equal(created.headers['idempotent-replayed'], 'false')
  assert.match(created.headers['idempotency-payload-hash'], /^[0-9a-f]{12}$/)
  const replay = await post(victim, '/api/companion', { action: 'report', report: report() }, 'api-report-0001')
  assert.equal(replay.status, 200)
  assert.equal(replay.headers['idempotent-replayed'], 'true')
  assert.equal(replay.body.reportId, created.body.reportId)
  const conflict = await post(victim, '/api/companion', { action: 'report', report: report({ urgency: 'low' }) }, 'api-report-0001')
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'idempotency_key_reused')

  const byHelper = await post(helper, '/api/companion', { action: 'report', report: report() }, 'api-report-0002')
  assert.equal(byHelper.status, 403)
  const reserved = await post(victim, '/api/companion', { action: 'report', report: report({ summary: '[STG] hide me' }) }, 'api-report-0003')
  assert.equal(reserved.status, 422)
  assert.equal(reserved.body.code, 'reserved_label')
})

test('views keep citizen and responder data apart', async () => {
  const status = await get(victim, '/api/companion?view=status')
  assert.equal(status.status, 200)
  assert.equal('agents' in status.body.status, false)
  assert.equal((await get(victim, '/api/companion?view=health')).status, 403)
  assert.equal((await get(helper, '/api/companion?view=health')).status, 200)
  assert.equal((await get(victim, '/api/companion?view=assignments')).status, 403)
  assert.equal((await get(helper, '/api/companion?view=my-reports')).status, 403)

  const mine = await get(victim, '/api/companion?view=my-reports')
  assert.equal(mine.status, 200)
  assert.ok(mine.body.reports.length >= 1)
  const ctx = await get(victim, `/api/companion?view=context&lat=${KUNDAPURA.latitude}&lng=${KUNDAPURA.longitude}&locality=Kundapura&district=Udupi`)
  assert.equal(ctx.status, 200)
  assert.equal(ctx.body.context.basis, 'distance')
  assert.equal(typeof ctx.body.context.sameAreaReports, 'number')
  assert.equal((await get(victim, '/api/companion?view=race')).body.enabled, false)
})

test('dispatch and decisions now require an Idempotency-Key', async () => {
  const dispatch = await post(helper, '/api/sena', { action: 'dispatch', incidentId: 'SNK-0001', unitId: 'X', priority: 'high', missionBrief: 'Go' })
  assert.equal(dispatch.status, 400)
  assert.equal(dispatch.body.code, 'idempotency_key_required')
  const decide = await post(helper, '/api/agents', { operation: 'decide', actionId: '00000000-0000-0000-0000-000000000000', decision: 'approve', reason: 'Looks right' })
  assert.equal(decide.status, 400)
  assert.equal(decide.body.code, 'idempotency_key_required')
  const decideMissing = await post(helper, '/api/agents', { operation: 'decide', actionId: '00000000-0000-0000-0000-000000000000', decision: 'approve', reason: 'Looks right' }, 'decide-missing-1')
  assert.equal(decideMissing.status, 404, 'with a key, an unknown action is still 404')
})

test('field updates over HTTP: helpers only, leases enforced, replays marked', async () => {
  const id = await t.createReport(victim, { summary: 'API field incident', location: KUNDAPURA })
  await t.moveReportToReview(helper, id)
  await t.verifyReport(helper, id)
  await t.rpc(helper, 'assign_sanket_report', { p_report_id: id, p_helper_id: helper, p_note: null })
  const unit = await t.createUnit()
  const d = await post(helper, '/api/sena', { action: 'dispatch', incidentId: id, unitId: unit, priority: 'high', missionBrief: 'Go' }, 'api-dispatch-01')
  assert.equal(d.status, 201)
  const orderId = d.body.order.id
  const again = await post(helper, '/api/sena', { action: 'dispatch', incidentId: id, unitId: unit, priority: 'high', missionBrief: 'Go' }, 'api-dispatch-01')
  assert.equal(again.status, 200)
  assert.equal(again.body.replayed, true)
  assert.equal(again.body.order.id, orderId)

  const body = { action: 'field_update', incidentId: id, expectedOrderId: orderId, status: 'en_route', note: 'Leaving now' }
  assert.equal((await post(victim, '/api/companion', body, 'api-field-0000')).status, 403)
  const first = await post(helper, '/api/companion', body, 'api-field-0001')
  assert.equal(first.status, 201, JSON.stringify(first.body))
  const replay = await post(helper, '/api/companion', body, 'api-field-0001')
  assert.equal(replay.status, 200)
  assert.equal(replay.headers['idempotent-replayed'], 'true')
  const stale = await post(helper, '/api/companion', { ...body, expectedOrderId: 'DSP-OLD' }, 'api-field-0002')
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'stale_order')
  const assignments = await get(helper, '/api/companion?view=assignments')
  assert.equal(assignments.body.assignments.find((a) => a.reportId === id).field.status, 'en_route')
})

test('the race check is refused unless the server opts in', async () => {
  delete process.env.ABHEDYA_ENABLE_RACE_CHECK
  const off = await post(admin, '/api/companion', { action: 'race_setup' })
  assert.equal(off.status, 403)
  assert.equal(off.body.code, 'race_check_disabled')
  process.env.ABHEDYA_ENABLE_RACE_CHECK = 'simulation'
  try {
    assert.equal((await post(helper, '/api/companion', { action: 'race_setup' })).status, 403, 'helpers cannot run it')
    const sim = await post(victim, '/api/companion', { action: 'report', simulationRunId: '00000000-0000-0000-0000-000000000000', report: report() }, 'api-simrep-01')
    assert.equal(sim.status, 403)
    const notRace = await post(admin, '/api/companion', { action: 'race_teardown', runId: '00000000-0000-0000-0000-000000000000' })
    assert.equal(notRace.status, 409, 'teardown only ends race-check runs')
  } finally {
    delete process.env.ABHEDYA_ENABLE_RACE_CHECK
  }
})

test('Run Race & Dedup Check: every concurrent outcome is deterministic and nothing live changes', async () => {
  const liveBefore = (await t.rpc(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).data
  process.env.ABHEDYA_ENABLE_RACE_CHECK = 'simulation'
  let report
  try {
    report = await runRaceCheck(transport(admin), { concurrency: 8 })
  } finally {
    delete process.env.ABHEDYA_ENABLE_RACE_CHECK
  }
  assert.equal(report.error, null)
  for (const s of report.steps) assert.equal(s.verdict, 'pass', `${s.title}: ${s.finding}`)
  assert.equal(report.passed, true)
  assert.deepEqual(report.steps.map((s) => s.id), [
    'report-retry-storm', 'report-key-reuse', 'report-near-duplicates', 'dispatch-retry-storm',
    'dispatch-double-assign', 'supplies-lease', 'order-lease', 'dataset-isolation',
  ])
  const storm = report.steps.find((s) => s.id === 'dispatch-double-assign')
  assert.equal(storm.attempts.length, 8)

  const [run] = await t.query('select scenario, status from public.simulation_runs where id = $1', [report.runId])
  assert.deepEqual(run, { scenario: 'Race and dedup check', status: 'completed' })
  const units = await t.query('select status from public.sena_response_units where simulation_run_id = $1', [report.runId])
  assert.ok(units.every((u) => u.status !== 'available'), 'the run\'s idle units are retired when it ends')

  const liveAfter = (await t.rpc(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).data
  assert.deepEqual(liveAfter.incidents, liveBefore.incidents, 'live incident counts are untouched')
  assert.deepEqual(liveAfter.units, liveBefore.units, 'live unit counts are untouched')
  assert.equal(liveAfter.activeOrders, liveBefore.activeOrders)
})

test('public reports from an anonymous session: 201, replay 200, then 429 with Retry-After', async () => {
  for (let i = 1; i <= 3; i += 1) {
    const sent = await post(anon, '/api/companion', { action: 'report', report: report({ summary: `Anonymous report ${i}` }) }, `api-anon-000${i}`)
    assert.equal(sent.status, 201, JSON.stringify(sent.body))
    assert.equal(sent.body.identity, 'unverified')
  }
  const replay = await post(anon, '/api/companion', { action: 'report', report: report({ summary: 'Anonymous report 1' }) }, 'api-anon-0001')
  assert.equal(replay.status, 200, 'a replay is answered before the limit')
  const limited = await post(anon, '/api/companion', { action: 'report', report: report({ summary: 'Anonymous report 4' }) }, 'api-anon-0004')
  assert.equal(limited.status, 429)
  assert.equal(limited.body.code, 'rate_limited')
  assert.equal(limited.headers['retry-after'], '900')
  const mine = await get(anon, '/api/companion?view=my-reports')
  assert.equal(mine.body.reports.length, 3, 'the anonymous session tracks its own reports')
  for (const view of ['health', 'assignments', 'open-incidents']) {
    assert.equal((await get(anon, `/api/companion?view=${view}`)).status, 403, `${view} is refused to an anonymous citizen`)
  }
  assert.equal((await post(anon, '/api/companion', { action: 'claim', reportId: 'SNK-0001' }, 'api-anon-claim1')).status, 403)
  assert.equal((await post(anon, '/api/companion', { action: 'field_update', incidentId: 'SNK-0001', expectedOrderId: 'X', status: 'on_scene' }, 'api-anon-field1')).status, 403)
})

test('responders list open incidents and claim one: 201, replay 200, second responder 409', async () => {
  const sent = await post(victim, '/api/companion', { action: 'report', report: report({ summary: 'Claim me via the API' }) }, 'api-claim-report')
  const reportId = sent.body.reportId
  await t.moveReportToReview(admin, reportId)
  await t.verifyReport(admin, reportId)
  const unit = await t.createUnit()
  const dispatched = await t.rpc(admin, 'ops_dispatch', {
    p_idempotency_key: `api-dispatch-${reportId}`, p_incident_id: reportId, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Evacuate', p_dataset_mode: 'live_demo',
  })
  assert.equal(dispatched.data.ok, true, JSON.stringify(dispatched))

  const open = await get(helper, '/api/companion?view=open-incidents')
  assert.equal(open.status, 200)
  assert.ok(open.body.incidents.some((i) => i.reportId === reportId))
  assert.equal((await get(victim, '/api/companion?view=open-incidents')).status, 403)

  assert.equal((await post(helper, '/api/companion', { action: 'claim', reportId })).body.code, 'idempotency_key_required')
  const claimed = await post(helper, '/api/companion', { action: 'claim', reportId }, 'api-claim-00001')
  assert.equal(claimed.status, 201, JSON.stringify(claimed.body))
  assert.equal(claimed.body.orderId, dispatched.data.order.id)
  assert.equal((await post(helper, '/api/companion', { action: 'claim', reportId }, 'api-claim-00001')).status, 200)
  const second = await post(helper2, '/api/companion', { action: 'claim', reportId }, 'api-claim-00002')
  assert.equal(second.status, 409)
  assert.equal(second.body.code, 'already_claimed')
  assert.equal((await post(victim, '/api/companion', { action: 'claim', reportId }, 'api-claim-00003')).status, 403)

  const mine = await get(helper, '/api/companion?view=assignments')
  assert.ok(mine.body.assignments.some((a) => a.reportId === reportId))
  assert.ok(!(await get(helper2, '/api/companion?view=open-incidents')).body.incidents.some((i) => i.reportId === reportId))
})

test('evidence view over HTTP: assigned responder only, no contact details', async () => {
  const id = await t.createReport(victim, { summary: 'API evidence incident', location: KUNDAPURA, reportedImpacts: { peopleTrapped: 3 } })
  await t.moveReportToReview(helper, id)
  await t.rpc(helper, 'assign_sanket_report', { p_report_id: id, p_helper_id: helper, p_note: null })
  const mine = await get(helper, `/api/companion?view=evidence&reportId=${id}`)
  assert.equal(mine.status, 200, JSON.stringify(mine.body))
  assert.equal(mine.body.evidence.report.peopleTrapped, 3)
  assert.ok(!JSON.stringify(mine.body).includes(victim), 'no reporter account id')
  assert.equal((await get(helper2, `/api/companion?view=evidence&reportId=${id}`)).status, 403)
  assert.equal((await get(victim, `/api/companion?view=evidence&reportId=${id}`)).status, 403)
  assert.equal((await get(helper, '/api/companion?view=evidence&reportId=SNK-NOPE')).status, 404)
})

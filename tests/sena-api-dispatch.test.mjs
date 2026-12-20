import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createSenaHandler } from '../api/sena/index.ts'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let victim
let helper

before(async () => {
  t = await createTestDb()
  victim = await t.createUser()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
})

after(async () => {
  await t?.db.close()
})

function request(method, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = '/api/sena'
  // Every request carries its own Idempotency-Key, which dispatch now requires.
  req.headers = { host: 'abhedya.test', authorization: 'Bearer test', 'idempotency-key': `test-${randomUUID()}` }
  if (body !== undefined) req.body = body
  return req
}

function response() {
  let raw = ''
  return {
    statusCode: 200,
    setHeader() {},
    end(chunk) {
      if (chunk) raw += String(chunk)
    },
    json() {
      return JSON.parse(raw || '{}')
    },
  }
}

/** Runs the real handler with authentication replaced by a fixed context. */
async function call(db, method, body) {
  const handler = createSenaHandler(async () => ({
    userId: helper,
    role: 'helper',
    displayName: 'Helper Asha',
    db,
    adminDb: db,
  }))
  const res = response()
  await handler(request(method, body), res)
  return { status: res.statusCode, body: res.json() }
}

async function verifiedIncident() {
  const id = await t.createReport(victim)
  await t.verifyReport(helper, id)
  return id
}

function dispatchBody(incidentId, unitId) {
  return { action: 'dispatch', incidentId, unitId, priority: 'high', missionBrief: 'Evacuate the ward', assignedBy: 'Spoofed Name' }
}

test('dispatch commits through the RPC and advances a report that is under review', async () => {
  const incident = await verifiedIncident()
  await t.moveReportToReview(helper, incident)
  const unitId = await t.createUnit()

  const { status, body } = await call(t.clientFor(helper), 'POST', dispatchBody(incident, unitId))
  assert.equal(status, 201)
  assert.equal(body.order.unitId, unitId)
  assert.equal(body.order.status, 'dispatched')
  assert.equal(body.order.assignedBy, 'Helper Asha', 'client-supplied assignedBy is ignored')
  assert.deepEqual(body.warnings, [])

  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'in_progress')
})

test('dispatch advances a verified but still submitted report to in_progress', async () => {
  const incident = await verifiedIncident() // still "submitted"
  const { status, body } = await call(t.clientFor(helper), 'POST', dispatchBody(incident, await t.createUnit()))
  assert.equal(status, 201)
  assert.deepEqual(body.warnings, [])
  assert.equal(body.incidentStatus, 'in_progress')
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'in_progress')
})

test('PATCH resolved resolves order, unit and report together', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const client = t.clientFor(helper)
  assert.equal((await call(client, 'POST', dispatchBody(incident, unitId))).status, 201)

  const { status, body } = await call(client, 'PATCH', {
    incidentId: incident, status: 'resolved', note: 'Family evacuated', outcome: { rescuedCount: 4 },
  })
  assert.equal(status, 200)
  assert.equal(body.order.status, 'resolved')
  assert.equal(body.order.outcome.rescuedCount, 4)
  assert.equal(body.incidentStatus, 'resolved')
  assert.deepEqual(body.warnings, [])

  const [unit] = await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [unitId])
  assert.deepEqual(unit, { status: 'available', assigned_incident_id: null })
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'resolved')

  const again = await call(client, 'PATCH', { incidentId: incident, status: 'resolved' })
  assert.equal(again.status, 409)
  assert.equal(again.body.code, 'no_active_dispatch')
})

test('structured RPC rejections map to HTTP status codes', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const db = t.clientFor(helper)
  assert.equal((await call(db, 'POST', dispatchBody(incident, unitId))).status, 201)

  const duplicate = await call(db, 'POST', dispatchBody(incident, await t.createUnit()))
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.code, 'incident_already_dispatched')
  assert.match(duplicate.body.error, /already has an active dispatch order/)

  const busy = await call(db, 'POST', dispatchBody(await verifiedIncident(), unitId))
  assert.equal(busy.status, 409)
  assert.equal(busy.body.code, 'unit_unavailable')

  const missing = await call(db, 'POST', dispatchBody('SNK-0000', unitId))
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'incident_not_found')

  const forbidden = await call(t.clientFor(victim), 'POST', dispatchBody(incident, unitId))
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body.code, 'forbidden')
})

test('reassign action approves a unit swap and returns both orders', async () => {
  const incident = await verifiedIncident()
  const db = t.clientFor(helper)
  const first = await call(db, 'POST', dispatchBody(incident, await t.createUnit()))
  const replacement = await t.createUnit()

  const { status, body } = await call(db, 'POST', {
    action: 'reassign',
    incidentId: incident,
    expectedOrderId: first.body.order.id,
    newUnitId: replacement,
    reason: 'Original unit diverted to a collapse',
  })
  assert.equal(status, 200)
  assert.equal(body.order.unitId, replacement)
  assert.equal(body.previousOrder.status, 'reassigned')
  assert.equal(body.previousOrder.supersededBy, body.order.id)

  const stale = await call(db, 'POST', {
    action: 'reassign',
    incidentId: incident,
    expectedOrderId: first.body.order.id,
    newUnitId: await t.createUnit(),
    reason: 'Second attempt on an outdated view',
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'stale_order')
})

test('Supabase errors returned by rpc() are surfaced, not swallowed', async () => {
  const missingFunction = {
    rpc: async () => ({ data: null, error: { message: 'Could not find the function', code: 'PGRST202' } }),
  }
  const notMigrated = await call(missingFunction, 'POST', dispatchBody('SNK-1', 'UNIT-1'))
  assert.equal(notMigrated.status, 503)
  assert.equal(notMigrated.body.code, 'migration_required')

  const failing = { rpc: async () => ({ data: null, error: { message: 'connection reset', code: '08006' } }) }
  const failed = await call(failing, 'POST', dispatchBody('SNK-1', 'UNIT-1'))
  assert.equal(failed.status, 500)
  assert.equal(failed.body.code, 'database_error')
  assert.match(failed.body.error, /connection reset/)

  const malformed = { rpc: async () => ({ data: { unexpected: true }, error: null }) }
  assert.equal((await call(malformed, 'POST', dispatchBody('SNK-1', 'UNIT-1'))).status, 502)
})

test('stage changes and field logs go through their RPCs, and closed orders are refused', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const client = t.clientFor(helper)
  assert.equal((await call(client, 'POST', dispatchBody(incident, unitId))).status, 201)

  const stage = await call(client, 'PATCH', { incidentId: incident, status: 'en_route', note: 'Boats launched', updatedBy: 'Spoofed' })
  assert.equal(stage.status, 200)
  assert.equal(stage.body.order.status, 'en_route')
  assert.equal(stage.body.order.fieldLogs.at(-1).by, 'Helper Asha', 'author comes from the profile')

  const log = await call(client, 'POST', { action: 'log', incidentId: incident, text: 'Water rising at the bridge', by: 'Spoofed' })
  assert.equal(log.status, 200)
  assert.equal(log.body.entry.by, 'Helper Asha')
  assert.equal(log.body.entry.stage, 'en_route')

  assert.equal((await call(client, 'PATCH', { incidentId: incident, status: 'resolved', note: 'Done' })).status, 200)
  const reopen = await call(client, 'PATCH', { incidentId: incident, status: 'en_route' })
  assert.equal(reopen.status, 409)
  assert.equal(reopen.body.code, 'order_closed')
  const lateLog = await call(client, 'POST', { action: 'log', incidentId: incident, text: 'Late note' })
  assert.equal(lateLog.status, 409)
  assert.equal(lateLog.body.code, 'order_closed')
})

test('dispatch makes no follow-up SANKET calls after the RPC', async () => {
  const order = {
    id: 'DSP-ABC', incident_id: 'SNK-1', unit_id: 'UNIT-1', unit_name: 'Unit One', status: 'dispatched',
    priority: 'high', mission_brief: 'x', dispatched_at: 'now', updated_at: 'now', assigned_by: 'Helper Asha',
    field_logs: [], outcome: null,
  }
  const calls = []
  const db = {
    rpc: async (name) => {
      calls.push(name)
      return { data: { ok: true, order, incidentStatus: 'in_progress' }, error: null }
    },
  }
  const { status, body } = await call(db, 'POST', dispatchBody('SNK-1', 'UNIT-1'))
  assert.equal(status, 201)
  assert.deepEqual(calls, ['ops_dispatch'], 'dispatch goes through the idempotent wrapper only')
  assert.equal(body.incidentStatus, 'in_progress')
  assert.deepEqual(body.warnings, [])
})

test('request validation errors return 400 with a code', async () => {
  const db = { rpc: async () => assert.fail('rpc must not be called') }
  const missing = await call(db, 'POST', { action: 'dispatch', incidentId: 'SNK-1' })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.code, 'invalid_input')

  const unknownAction = await call(db, 'POST', { action: 'teleport' })
  assert.equal(unknownAction.status, 400)

  const reservedStage = await call(db, 'PATCH', { incidentId: 'SNK-1', status: 'reassigned' })
  assert.equal(reservedStage.status, 400)
  assert.match(reservedStage.body.error, /Unsupported dispatch stage/)

  const badJson = await call(db, 'POST', '{not json')
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.code, 'invalid_body')
})

test('a unit from another dataset is refused with 409 dataset_mismatch, not a server error', async () => {
  const incident = await t.createReport(victim, { summary: '[STG] Dataset check' })
  await t.moveReportToReview(helper, incident)
  await t.verifyReport(helper, incident)
  const liveUnit = await t.createUnit()

  const { status, body } = await call(t.clientFor(helper), 'POST', { ...dispatchBody(incident, liveUnit), datasetMode: 'qa' })
  assert.equal(status, 409, JSON.stringify(body))
  assert.equal(body.code, 'dataset_mismatch')
  assert.match(body.error ?? body.message ?? '', /live data and cannot serve a test fixture incident/)
  const [unit] = await t.query('select status from public.sena_response_units where id = $1', [liveUnit])
  assert.equal(unit.status, 'available')
})

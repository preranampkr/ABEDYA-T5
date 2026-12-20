// Offline outbox: writes made without signal wait on the device and are sent in order later, with
// the key of their first attempt. Driven against the real database functions behind /api/companion.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { classify, createOutbox } from '../src/features/companion/outbox.ts'

let t
let admin
let helper
let citizen
let n = 0

const memoryStorage = () => {
  const map = new Map()
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}
const draft = (summary) => ({
  reportType: 'sos', category: 'flooding', urgency: 'critical', assistanceNeeds: ['rescue'], summary, details: summary,
  location: { label: 'Near the temple', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069, source: 'device' },
  reporter: { name: 'Public Reporter', phone: '+919000000321', contactPreference: 'phone' },
})
const prepareReport = (report) => ({ kind: 'report', body: { action: 'report', report }, key: `abh-pub-offline-${++n}-${Date.now()}` })
const prepareField = (u) => ({ kind: 'field_update', body: { action: 'field_update', ...u }, key: `abh-field-offline-${++n}-${Date.now()}` })

/** The server side of /api/companion for these two writes: the same database functions and key. */
function server(user, { network = true } = {}) {
  const state = { network, calls: 0, arrivedButLost: 0 }
  const send = async (item) => {
    state.calls++
    if (state.network === false) return { ok: false, retry: true, message: 'No connection. Nothing was sent; check your network and try again.' }
    const b = item.body
    const { data, error } = b.action === 'report'
      ? await t.rpc(user, 'ops_submit_report', { p_idempotency_key: item.key, p_report: b.report, p_simulation_run_id: null })
      : await t.rpc(user, 'ops_field_update', { p_idempotency_key: item.key, p_incident_id: b.incidentId, p_expected_order_id: b.expectedOrderId,
        p_status: b.status, p_note: b.note ?? null, p_rescued_count: b.rescuedCount ?? null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo' })
    if (error) return classify(500, { error: error.message })
    if (state.network === 'drops-answer') { state.arrivedButLost++; return { ok: false, retry: true, message: 'The connection dropped before the answer arrived.' } }
    return classify(data.ok ? 200 : 409, data.ok ? data : { error: data.message ?? data.code })
  }
  return { state, send }
}
const reportsWith = async (summary) => (await t.query('select id from public.sanket_reports where summary = $1', [summary])).length

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Outbox Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen' })
})
after(async () => t?.db.close())

test('a report written without signal waits, then is sent once when the signal returns', async () => {
  const box = createOutbox(memoryStorage())
  const srv = server(citizen, { network: false })
  const summary = 'Water up to the windows, family of four on the roof'
  box.add(prepareReport(draft(summary)), 'public', `SOS: ${summary}`)
  const offline = await box.flush(srv.send)
  assert.deepEqual(offline, { sent: 0, refused: 0, waiting: 1 })
  assert.equal(box.list()[0].attempts, 1)
  assert.match(box.list()[0].lastError, /No connection/)
  assert.equal(await reportsWith(summary), 0, 'nothing reached responders yet')

  srv.state.network = true
  assert.deepEqual(await box.flush(srv.send), { sent: 1, refused: 0, waiting: 0 })
  assert.equal(await reportsWith(summary), 1)
  assert.match(box.sent()[0].result.reportId, /^SNK-/)
  assert.deepEqual(await box.flush(srv.send), { sent: 0, refused: 0, waiting: 0 }, 'nothing is sent twice')
  assert.equal(await reportsWith(summary), 1)
})

test('the request arrived but the answer was lost: the resend replays it, never a second report', async () => {
  const box = createOutbox(memoryStorage())
  const srv = server(citizen, { network: 'drops-answer' })
  const summary = 'Old man alone in the house behind the school, water rising'
  box.add(prepareReport(draft(summary)), 'public', 'SOS')
  await box.flush(srv.send)
  assert.equal(srv.state.arrivedButLost, 1)
  assert.equal(box.list().length, 1, 'still shown as not confirmed')
  srv.state.network = true
  await box.flush(srv.send)
  const firstAttempt = (await t.query('select id from public.sanket_reports where summary = $1', [summary]))[0].id
  assert.equal(box.sent()[0].result.reportId, firstAttempt, 'the resend returns the report the first attempt created')
  assert.equal(await reportsWith(summary), 1, 'exactly one report')
})

test('the outbox survives closing the app; the same write queued twice is one item', async () => {
  const storage = memoryStorage()
  const write = prepareReport(draft('Road to the hospital cut by water near the bridge'))
  createOutbox(storage).add(write, 'public', 'Report')
  const reopened = createOutbox(storage)
  assert.equal(reopened.list().length, 1)
  reopened.add(write, 'public', 'Report')
  assert.equal(reopened.list().length, 1)
})

test('responder updates are sent in their order; a refused one is shown and the rest continue', async () => {
  const sub = (await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: 'outbox-dispatch-0001', p_report: draft('Boat needed at the river bank colony'), p_simulation_run_id: null })).data
  await t.moveReportToReview(admin, sub.reportId)
  await t.verifyReport(admin, sub.reportId)
  const unit = await t.createUnit()
  const dispatch = (await t.rpc(admin, 'ops_dispatch', { p_idempotency_key: 'outbox-dispatch-0002', p_incident_id: sub.reportId, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: 'live_demo' })).data
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  const claim = (await t.rpc(helper, 'companion_claim_incident', { p_idempotency_key: 'outbox-claim-00001', p_report_id: sub.reportId, p_dataset_mode: 'live_demo' })).data
  assert.equal(claim.ok, true, JSON.stringify(claim))
  const order = dispatch.order.id

  const box = createOutbox(memoryStorage())
  const srv = server(helper, { network: false })
  const base = { incidentId: sub.reportId, datasetMode: 'live_demo' }
  box.add(prepareField({ ...base, expectedOrderId: order, status: 'en_route' }), 'account', 'On the way')
  box.add(prepareField({ ...base, expectedOrderId: 'DSP-NOT-THIS-ONE', status: 'on_scene', note: 'wrong order' }), 'account', 'On scene (stale)')
  box.add(prepareField({ ...base, expectedOrderId: order, status: 'on_scene' }), 'account', 'On scene')
  await box.flush(srv.send)
  assert.equal(srv.state.calls, 1, 'stops at the first one that must wait, so order is kept')
  srv.state.network = true
  const r = await box.flush(srv.send)
  assert.deepEqual(r, { sent: 2, refused: 1, waiting: 0 })
  const refused = box.list()
  assert.equal(refused.length, 1)
  assert.equal(refused[0].state, 'refused')
  assert.equal(refused[0].label, 'On scene (stale)')
  const logs = await t.query('select status from public.ops_field_reports where order_id = $1 order by id', [order])
  assert.deepEqual(logs.map((l) => l.status), ['en_route', 'on_scene'], 'applied in the order written; the refused one left no record')
  box.dismiss(refused[0].id)
  assert.equal(box.list().length, 0)
})

test('how answers are treated: network trouble and server faults wait, other refusals are shown', () => {
  assert.equal(classify(200, { reportId: 'SNK-1' }).ok, true)
  for (const status of [0, 401, 408, 429, 500, 503]) assert.equal(classify(status, {}).retry, true, `HTTP ${status} waits`)
  for (const status of [400, 403, 409, 422]) assert.equal(classify(status, { error: 'x' }).retry, false, `HTTP ${status} is shown`)
})

test('one session never sends or blocks another session\'s items', async () => {
  const box = createOutbox(memoryStorage())
  box.add(prepareReport(draft('Account report waiting')), 'account', 'A')
  box.add(prepareReport(draft('Public report waiting for its own session')), 'public', 'P')
  const seen = []
  await box.flush(async (item) => { seen.push(item.audience); return { ok: false, retry: true, message: 'offline' } }, (i) => i.audience === 'public')
  assert.deepEqual(seen, ['public'])
})

// Dispatch cancellation (20270102000100): a person stands down an active dispatch with a reason;
// the unit is released, the report returns to review, everything is audited, the citizen is told
// without the internal reason, and the operation is idempotent and race-safe.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { createSenaHandler } from '../api/sena/index.ts'

let t
let admin
let helper
let otherHelper

function agentDb() {
  return {
    async rpc(name, args) {
      const converted = Object.fromEntries(Object.entries(args).map(([key, value]) => [
        key, Array.isArray(value) ? `{${value.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',')}}` : value,
      ]))
      const { data, error } = await t.rpc(null, name, converted, 'service_role')
      if (error) throw new Error(`${name}: ${error.message}`)
      return data
    },
  }
}
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
let n = 0
const key = (p) => `cancel-test-${p}-${++n}`
const REASON = 'Unit needed at a larger incident nearby'

/** A citizen report, verified, dispatched by an admin and claimed by the helper. */
async function dispatched({ label = '' } = {}) {
  const citizen = await t.createUser({ anonymous: !label })
  const owner = label ? await t.createUser({ role: 'victim', displayName: '[STG] Citizen' }) : citizen
  const id = label
    ? await t.createReport(owner, { summary: `${label}Flooded lane ${++n}`, location: { label: 'x', locality: `Lane ${n}`, taluk: 'Udupi', district: 'Udupi', latitude: 12 + n * 0.1, longitude: 75 } })
    : (await ok(citizen, 'ops_submit_report', { p_idempotency_key: key('report'), p_simulation_run_id: null, p_report: {
        reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary: `Water rising in lane ${++n}`, details: 'Two people upstairs.',
        location: { label: 'x', locality: `Lane ${n}`, taluk: 'Udupi', district: 'Udupi', latitude: 12 + n * 0.1, longitude: 75 },
        reporter: { name: 'R', phone: '+919800000002', contactPreference: 'phone' } } })).reportId
  const mode = label ? 'qa' : 'live_demo'
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
  assert.equal(r.ok, true, JSON.stringify(r))
  await t.moveReportToReview(admin, id)
  await t.verifyReport(admin, id)
  const unit = await t.createUnit(label ? { id: `UNIT-STGTEST-cancel-${n}`, name: '[STG] Test boat' } : {})
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('dispatch'), p_incident_id: id, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: mode })
  assert.equal(d.ok, true, JSON.stringify(d))
  if (!label) assert.equal((await ok(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: id, p_dataset_mode: mode })).ok, true)
  return { id, unit, orderId: d.order.id, citizen, incident: r.incidentId, mode }
}
const cancel = (who, x, extra = {}) => ok(who, 'ops_cancel_dispatch', {
  p_idempotency_key: extra.key ?? key('cancel'), p_incident_id: x.id, p_expected_order_id: extra.order ?? x.orderId,
  p_reason: extra.reason ?? REASON, p_dataset_mode: extra.mode ?? x.mode,
})
const order = async (id) => (await t.query('select status, cancelled_by_label, cancellation_reason, cancelled_at, released_at from public.sena_dispatch_orders where id = $1', [id]))[0]
const unitState = async (id) => (await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [id]))[0]
const reportStatus = async (id) => (await t.query('select status::text s from public.sanket_reports where id = $1', [id]))[0].s

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer Meera' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  otherHelper = await t.createUser({ role: 'helper', displayName: 'Responder Divya' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('a person cancels a dispatch: order closed with reason, unit released, report back to review, all recorded', async () => {
  const x = await dispatched()
  const before = await reportStatus(x.id)
  const k = key('cancel')
  const r = await cancel(helper, x, { key: k })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.incidentStatus, 'under_review')

  const o = await order(x.orderId)
  assert.deepEqual([o.status, o.cancelled_by_label, o.cancellation_reason], ['cancelled', 'Responder Kiran', REASON])
  assert.ok(o.cancelled_at && o.released_at)
  assert.deepEqual(await unitState(x.unit), { status: 'available', assigned_incident_id: null })
  assert.equal(await reportStatus(x.id), 'under_review')
  assert.equal((await t.query('select count(*)::int n from public.sanket_report_assignments where report_id = $1 and ended_at is null', [x.id]))[0].n, 0, 'responder assignment ended')

  const [audit] = await t.query(`select actor_id, changed_fields from public.audit_records where action = 'sena_dispatch_cancelled' and entity_id = $1`, [x.orderId])
  assert.equal(audit.actor_id, helper)
  assert.equal(audit.changed_fields.reason, REASON)
  assert.equal(audit.changed_fields.previous_report_status, before)
  const [history] = await t.query(`select note from public.sanket_report_status_history where report_id = $1 and to_status = 'under_review' order by created_at desc, id desc limit 1`, [x.id])
  assert.ok(!history.note.includes(REASON), 'the reporter-visible history does not carry the internal reason')

  const inbox = await ok(x.citizen, 'companion_my_notifications', { p_limit: 50 })
  const stood = inbox.items.find((i) => i.title === 'Team stood down')
  assert.ok(stood, 'citizen notified in the app')
  assert.match(stood.body, /stood down\. Responders are arranging the next step/)
  assert.ok(!JSON.stringify(inbox).includes(REASON), 'no internal reason in the citizen inbox')

  const [event] = await t.query(`select id from public.agent_events where event_type = 'dispatch.cancelled' and payload->>'orderId' = $1`, [x.orderId])
  assert.ok(event, 'dispatch.cancelled emitted')
  assert.deepEqual((await t.query('select agent from public.agent_tasks where event_id = $1', [event.id])).map((a) => a.agent), ['SANDESH'])

  // Idempotent: the same request replays; another request finds nothing to cancel.
  const replay = await cancel(helper, x, { key: k })
  assert.deepEqual([replay.ok, replay.replayed], [true, true])
  assert.equal((await cancel(helper, x)).code, 'no_active_dispatch')
  assert.equal((await t.query(`select count(*)::int n from public.audit_records where action = 'sena_dispatch_cancelled' and entity_id = $1`, [x.orderId]))[0].n, 1)

  // Closed for everyone: field updates and claims are refused; the incident can be dispatched again.
  const fu = await ok(helper, 'ops_field_update', { p_idempotency_key: key('fu'), p_incident_id: x.id, p_expected_order_id: x.orderId, p_status: 'en_route', p_note: null, p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo' })
  assert.equal(fu.ok, false, 'no field updates on a cancelled order')
  const again = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('redispatch'), p_incident_id: x.id, p_unit_id: x.unit, p_priority: 'high', p_mission_brief: 'Second attempt', p_dataset_mode: 'live_demo' })
  assert.equal(again.ok, true, `the same unit can be dispatched again: ${JSON.stringify(again)}`)
})

test('refusals: reason, role, stale order and dataset', async () => {
  const x = await dispatched()
  assert.equal((await cancel(helper, x, { reason: 'too short' })).code, 'invalid_input')
  assert.equal((await cancel(x.citizen, x)).code, 'forbidden')
  assert.ok((await t.rpc(null, 'ops_cancel_dispatch', { p_idempotency_key: key('anon'), p_incident_id: x.id, p_expected_order_id: x.orderId, p_reason: REASON }, 'anon')).error)
  assert.equal((await cancel(helper, x, { order: 'DSP-STALE0000' })).code, 'stale_order')
  assert.equal((await order(x.orderId)).status, 'dispatched', 'nothing changed')

  const fixture = await dispatched({ label: '[STG] ' })
  assert.equal((await cancel(admin, fixture, { mode: 'live_demo' })).code, 'dataset_mismatch')
  assert.equal((await cancel(admin, fixture, { mode: 'qa' })).ok, true)
})

test('concurrent operations: exactly one cancel wins; resolve and reassign after cancel are refused', async () => {
  const x = await dispatched()
  const results = await Promise.all([cancel(helper, x), cancel(otherHelper, x), cancel(admin, x)])
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results))
  assert.ok(results.filter((r) => !r.ok).every((r) => r.code === 'no_active_dispatch'))
  assert.equal((await t.query(`select count(*)::int n from public.audit_records where action = 'sena_dispatch_cancelled' and entity_id = $1`, [x.orderId]))[0].n, 1)

  const resolve = await t.rpc(helper, 'sena_resolve_dispatch', { p_incident_id: x.id, p_note: 'done', p_outcome: null, p_expected_order_id: x.orderId })
  assert.equal(resolve.data?.code ?? resolve.error?.code, 'no_active_dispatch')
  const other = await t.createUnit()
  const reassign = await t.rpc(helper, 'sena_reassign_unit', { p_incident_id: x.id, p_expected_order_id: x.orderId, p_new_unit_id: other, p_reason: 'Boat engine failure on the original unit' })
  assert.equal(reassign.data?.ok, false)

  // Cancel racing a field update: either order, the order ends cancelled and the unit free.
  const y = await dispatched()
  await Promise.all([
    cancel(admin, y),
    t.rpc(helper, 'ops_field_update', { p_idempotency_key: key('race-fu'), p_incident_id: y.id, p_expected_order_id: y.orderId, p_status: 'en_route', p_note: null, p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo' }),
  ])
  assert.equal((await order(y.orderId)).status, 'cancelled')
  assert.deepEqual(await unitState(y.unit), { status: 'available', assigned_incident_id: null })
})

test('SANDESH drafts a citizen update without the reason; the API answers and requires a key', async () => {
  const x = await dispatched()
  const call = async (body, withKey = true) => {
    const req = new EventEmitter()
    req.method = 'POST'; req.url = '/api/sena'
    req.headers = { host: 'abhedya.test', authorization: 'Bearer test', ...(withKey ? { 'idempotency-key': `api-${randomUUID()}` } : {}) }
    req.body = body
    let raw = ''
    const res = { statusCode: 200, setHeader() {}, end(c) { if (c) raw += String(c) } }
    await createSenaHandler(async () => ({ userId: admin, role: 'admin', displayName: 'Duty Officer Meera', db: t.clientFor(admin), adminDb: t.clientFor(admin) }))(req, res)
    return { status: res.statusCode, body: JSON.parse(raw || '{}') }
  }
  assert.equal((await call({ action: 'cancel', incidentId: x.id, expectedOrderId: x.orderId, reason: REASON }, false)).status, 400, 'key required')
  const r = await call({ action: 'cancel', incidentId: x.id, expectedOrderId: x.orderId, reason: REASON })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.order.status, 'cancelled')
  assert.equal((await call({ action: 'cancel', incidentId: x.id, expectedOrderId: x.orderId, reason: REASON })).status, 409, 'nothing left to cancel')

  await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'cancel-worker', log: () => {} })
  const [draft] = await t.query(`select status, args from public.agent_actions where action_type = 'sandesh.citizen_update' and idempotency_key like 'sandesh.cancelled:%' and target_id = $1`, [x.id])
  assert.ok(draft, 'SANDESH drafted the stood-down update')
  assert.equal(draft.status, 'awaiting_approval', 'still needs a person under the supervised cap')
  assert.match(draft.args.body, /has been stood down\. Responders are arranging the next step/)
  assert.ok(!draft.args.body.includes(REASON))
})

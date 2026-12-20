// RAKSHA recommendations (20270102000300): a blocked team gets an executable, human-approved
// reassignment to the best free unit of the same dataset; a priority rise gets reinforcement
// advice that dispatches nothing. Guards re-check everything at approval; races fail safely.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper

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
const worker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'recs-worker', log: () => {} })
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
let n = 0
const key = (p) => `recs-${p}-${++n}`

/** A live report dispatched to a unit, claimed, then reported blocked. */
async function blockedIncident({ fixture = false } = {}) {
  n += 1
  const owner = await t.createUser(fixture ? { role: 'victim', displayName: '[STG] Citizen' } : { anonymous: true })
  const location = { label: 'x', locality: `Ward ${n}`, taluk: 'Udupi', district: 'Udupi', latitude: 12.0 + n * 0.3, longitude: 75.5 }
  const id = fixture
    ? await t.createReport(owner, { summary: `[STG] Water rising ${n}`, location })
    : (await ok(owner, 'ops_submit_report', { p_idempotency_key: key('report'), p_simulation_run_id: null, p_report: {
        reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary: `Water rising in ward ${n}`,
        details: 'Two people upstairs.', location, reporter: { name: 'R', phone: '+919800000003', contactPreference: 'phone' } } })).reportId
  const mode = fixture ? 'qa' : 'live_demo'
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
  await t.moveReportToReview(admin, id)
  await t.verifyReport(admin, id)
  const unit = await t.createUnit(fixture ? { id: `UNIT-STGTEST-first-${n}`, name: '[STG] First boat' } : {})
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('dispatch'), p_incident_id: id, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: mode })
  assert.equal(d.ok, true, JSON.stringify(d))
  if (!fixture) assert.equal((await ok(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: id, p_dataset_mode: mode })).ok, true)
  await worker()
  await t.query(`update public.agent_actions set status = 'rejected' where status in ('awaiting_approval', 'escalated')`)
  // Test-dataset incidents are reported blocked by the test itself (no claimed responder here).
  const fu = fixture ? null : await (ok(helper, 'ops_field_update', { p_idempotency_key: key('blocked'), p_incident_id: id, p_expected_order_id: d.order.id, p_status: 'blocked', p_note: 'Bridge washed away at the canal', p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: mode }))
  if (!fixture) assert.equal(fu.ok, true, JSON.stringify(fu))
  return { id, owner, unit, orderId: d.order.id, incident: r.incidentId, mode }
}
const proposals = (id, type) => t.query(`select id, status, args, rationale from public.agent_actions where target_id = $1 and action_type = $2 order by created_at`, [id, type])
const decide = (a, decision, mode = 'live_demo') => ok(admin, 'ops_decide_action', { p_idempotency_key: key('decide'), p_action_id: a.id, p_decision: decision, p_reason: 'Duty officer decision', p_dataset_mode: mode, p_args_patch: null })
const unitState = async (id) => (await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [id]))[0]

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer Meera' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('a blocked team gets a review and an executable reassignment that waits for a person', async () => {
  const x = await blockedIncident()
  await worker()
  assert.equal((await proposals(x.id, 'raksha.review_response')).length, 1, 'the review is still filed')
  const [p] = await proposals(x.id, 'raksha.reassign_unit')
  assert.ok(p, 'reassignment proposed')
  assert.equal(p.status, 'awaiting_approval', 'consequential: a person decides')
  assert.notEqual(p.args.newUnitId, x.unit, 'never the blocked unit')
  assert.equal(p.args.expectedOrderId, x.orderId)
  assert.equal(p.args.distanceBasis, 'straight_line')
  assert.ok(p.args.candidates.length >= 1 && p.args.candidates.every((c) => !c.id.startsWith('UNIT-STGTEST-')), 'live units only for a live incident')
  assert.match(p.rationale, /Best available replacement: .*\(\d\/\d capabilities/)
  assert.match(p.rationale, /km straight-line|distance unknown/)

  await decide(p, 'approve')
  assert.equal((await t.query('select status from public.agent_actions where id = $1', [p.id]))[0].status, 'executed')
  const orders = await t.query(`select id, unit_id, status, superseded_by, reassignment_reason from public.sena_dispatch_orders where incident_id = $1 order by dispatched_at`, [x.id])
  assert.deepEqual(orders.map((o) => o.status), ['reassigned', 'dispatched'])
  assert.equal(orders[1].unit_id, p.args.newUnitId)
  assert.match(orders[0].reassignment_reason, /Approved RAKSHA recommendation: team blocked: Bridge washed away/)
  assert.deepEqual(await unitState(x.unit), { status: 'available', assigned_incident_id: null }, 'the blocked unit is released')
  assert.equal((await unitState(p.args.newUnitId)).status, 'deployed')
  const inbox = await ok(x.owner, 'companion_my_notifications', { p_limit: 50 })
  assert.ok(inbox.items.some((i) => i.kind === 'team_assigned' && i.body.includes(x.id)), 'the citizen hears a team is assigned')
})

test('guards hold at approval: a changed order or a unit taken in the meantime means nothing happens', async () => {
  const a = await blockedIncident()
  await worker()
  const [pa] = await proposals(a.id, 'raksha.reassign_unit')
  await ok(admin, 'ops_cancel_dispatch', { p_idempotency_key: key('cancel'), p_incident_id: a.id, p_expected_order_id: a.orderId, p_reason: 'Stood down by the control room', p_dataset_mode: 'live_demo' })
  await decide(pa, 'approve')
  const [after1] = await t.query('select status, error from public.agent_actions where id = $1', [pa.id])
  // Refused at execution by the locked reassignment RPC: the order it names is no longer active.
  assert.equal(after1.status, 'failed', 'a cancelled order is never reassigned')
  assert.equal(after1.error.code, 'no_active_dispatch')
  assert.equal((await t.query(`select count(*)::int n from public.sena_dispatch_orders where incident_id = $1`, [a.id]))[0].n, 1, 'no new order')

  const b = await blockedIncident()
  await worker()
  const [pb] = await proposals(b.id, 'raksha.reassign_unit')
  const other = await t.createReport(await t.createUser({ role: 'victim' }), { summary: `Separate emergency ${++n}`, location: { label: 'y', locality: `Far ${n}`, taluk: 'Udupi', district: 'Udupi', latitude: 9.0, longitude: 77.9 } })
  await t.moveReportToReview(admin, other)
  await t.verifyReport(admin, other)
  const taken = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('take'), p_incident_id: other, p_unit_id: pb.args.newUnitId, p_priority: 'high', p_mission_brief: 'Elsewhere', p_dataset_mode: 'live_demo' })
  assert.equal(taken.ok, true, JSON.stringify(taken))
  await decide(pb, 'approve')
  const [after2] = await t.query('select status, error from public.agent_actions where id = $1', [pb.id])
  assert.equal(after2.status, 'failed', 'a unit taken in the meantime is never double-assigned')
  assert.ok(after2.error?.code, JSON.stringify(after2.error))
  assert.equal((await t.query(`select status from public.sena_dispatch_orders where id = $1`, [b.orderId]))[0].status, 'dispatched', 'the original order is untouched')

  const c = await blockedIncident()
  await worker()
  const [pc] = await proposals(c.id, 'raksha.reassign_unit')
  await decide(pc, 'reject')
  assert.equal((await t.query(`select count(*)::int n from public.sena_dispatch_orders where incident_id = $1`, [c.id]))[0].n, 1, 'rejecting keeps the current team')
})

test('a test-dataset incident is only ever offered test units', async () => {
  const x = await blockedIncident({ fixture: true })
  await t.createUnit({ id: 'UNIT-STGTEST-spare', name: '[STG] Spare boat' })
  const blocked = await ok(admin, 'ops_field_update', { p_idempotency_key: key('fx-blocked'), p_incident_id: x.id, p_expected_order_id: x.orderId, p_status: 'blocked', p_note: 'Road closed', p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'qa' })
  if (blocked.ok) {
    await worker()
    const [p] = await proposals(x.id, 'raksha.reassign_unit')
    assert.ok(p, 'reassignment proposed')
    assert.ok(p.args.candidates.every((c) => c.id.startsWith('UNIT-STGTEST-')), JSON.stringify(p.args.candidates))
  } else {
    // Admins may not file field reports; the candidate search itself is the dataset boundary.
    const [{ c }] = await t.query('select public.agent_candidate_units($1) as c', [x.id])
    assert.ok(c.every((u) => u.id.startsWith('UNIT-STGTEST-')))
  }
})

test('a priority rise above the order gets reinforcement advice; acknowledging dispatches nothing', async () => {
  const x = await blockedIncident()
  await t.query(`select public.agent_emit_event('incident.priority_changed', 'incident', $1,
    jsonb_build_object('incidentId', $1::text, 'primaryReportId', $2::text, 'from', 'high', 'to', 'critical', 'orderId', $3::text, 'orderPriority', 'high'),
    $2, null, 'test-priority-rise:' || $1)`, [x.incident, x.id, x.orderId])
  await worker()
  const [r] = await proposals(x.id, 'raksha.reinforce')
  assert.ok(r, 'reinforcement advice recorded')
  assert.equal(r.status, 'escalated')
  assert.ok(r.args.candidates.length >= 1 && r.args.candidates.every((c) => c.id !== x.unit))
  assert.match(r.rationale, /ABHEDYA keeps one active order per incident, so a person arranges any reinforcement; nothing is dispatched/)
  await decide(r, 'approve')
  assert.equal((await t.query('select status from public.agent_actions where id = $1', [r.id]))[0].status, 'executed')
  assert.equal((await t.query(`select count(*)::int n from public.sena_dispatch_orders where incident_id = $1`, [x.id]))[0].n, 1, 'no second order')
})

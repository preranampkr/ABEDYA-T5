// Situation figures (20261225000100): an incident whose primary report is resolved or
// closed is no longer counted as open, matching NIRIKSHA matching and the Command
// Centre queue. The incident row itself is not changed.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let admin
let helper
let citizen

const BYNDOOR = { label: 'Fishing harbour', locality: 'Byndoor', taluk: 'Byndoor', district: 'Udupi', latitude: 13.8660, longitude: 74.6330 }

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const figures = async () => (await ok(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents
const field = (key, args) => ok(helper, 'ops_field_update', {
  p_idempotency_key: key, p_note: null, p_rescued_count: null, p_supplies: null,
  p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...args,
})

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Situation Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen With Account' })
})

after(async () => t?.db.close())

test('a rescued incident leaves the open figures; its row is resolved too', async () => {
  const report = await t.createReport(citizen, { summary: 'Boat capsized near the harbour', urgency: 'critical', location: BYNDOOR })
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [report])
  assert.equal(r.ok, true, JSON.stringify(r))
  const incident = r.incidentId

  const base = await figures()
  assert.ok(base.open >= 1, 'the new incident is counted while it is open')

  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', {
    p_idempotency_key: `dispatch-${report}`, p_incident_id: report, p_unit_id: unit,
    p_priority: 'critical', p_mission_brief: 'Boat rescue at the harbour', p_dataset_mode: 'live_demo',
  })
  assert.equal(d.ok, true, JSON.stringify(d))
  const claimed = await ok(helper, 'companion_claim_incident', { p_idempotency_key: 'situation-claim', p_report_id: report, p_dataset_mode: 'live_demo' })
  assert.equal(claimed.ok, true, JSON.stringify(claimed))
  assert.equal((await figures()).open, base.open, 'still open while the team is on the way')

  const done = await field('situation-rescued', { p_incident_id: report, p_expected_order_id: d.order.id, p_status: 'rescued', p_rescued_count: 2 })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal((await t.query(`select status::text s from public.sanket_reports where id = $1`, [report]))[0].s, 'resolved')

  const afterRescue = await figures()
  assert.equal(afterRescue.open, base.open - 1, 'a resolved incident is no longer open')
  // Since 20270102000700 the incident record itself is resolved with its primary report.
  assert.equal((await t.query(`select status from public.niriksha_incidents where id = $1`, [incident]))[0].status, 'resolved',
    'the incident row follows its resolved primary report')
  const [{ accepts }] = await t.query(`select public.niriksha_incident_accepts_reports($1) as accepts`, [incident])
  assert.equal(accepts, false, 'the same rule NIRIKSHA already uses for matching')
})

test('a closed (dismissed) only report leaves the open figures too', async () => {
  const report = await t.createReport(citizen, { summary: 'Water at the door in Shiroor', location: { ...BYNDOOR, locality: 'Shiroor', latitude: 13.9300, longitude: 74.6000 } })
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [report])
  assert.equal(r.ok, true, JSON.stringify(r))
  const before = (await figures()).open
  const dismissed = await ok(admin, 'ops_dismiss_report', {
    p_idempotency_key: 'situation-dismiss', p_report_id: report, p_category: 'test_record', p_reason: 'Situation figures test', p_dataset_mode: 'live_demo',
  })
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed))
  assert.equal((await figures()).open, before - 1)
})

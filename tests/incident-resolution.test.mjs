// Incident record lifecycle (20270102000700): when the primary report's rescue is resolved, the
// NIRIKSHA incident becomes 'resolved' in the same transaction, and finished incidents refuse
// changes. Existing records change only through the confirmed, opt-in backfill.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let helper
let admin
let victim
let place = 0

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const incidentOf = async (report) => (await t.query(
  `select i.* from public.niriksha_incidents i join public.niriksha_incident_reports m on m.incident_id = i.id
   where m.report_id = $1 and m.ended_at is null`, [report]))[0]

/** A verified report in its own incident, assigned to the helper, with an approved dispatch. */
async function dispatched() {
  place += 1
  const loc = { label: 'x', locality: `Res ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 12.1 + place * 0.3, longitude: 75.1 }
  const report = await t.createReport(victim, { summary: `Family stuck on roof ${place}`, location: loc, reportedImpacts: { peopleTrapped: 3 } })
  await t.moveReportToReview(helper, report)
  await t.verifyReport(helper, report)
  await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'test', $1, 'new', null)`, [report])
  await ok(helper, 'assign_sanket_report', { p_report_id: report, p_helper_id: helper, p_note: 'Taking this one' })
  const unit = await t.createUnit({ name: `Res unit ${place}` })
  const d = await ok(helper, 'ops_dispatch', {
    p_idempotency_key: `res-dispatch-${place}`, p_incident_id: report, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Evacuate', p_dataset_mode: 'live_demo',
  })
  assert.equal(d.ok, true, JSON.stringify(d))
  return { report, orderId: d.order.id, loc }
}
const rescue = (report, orderId, key) => ok(helper, 'ops_field_update', {
  p_idempotency_key: key, p_incident_id: report, p_expected_order_id: orderId, p_status: 'rescued',
  p_note: 'All three brought to the relief camp', p_rescued_count: 3, p_supplies: null,
  p_expected_supplies_version: null, p_dataset_mode: 'live_demo',
})

before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Res Helper' })
  admin = await t.createUser({ role: 'admin', displayName: 'Res Admin' })
  victim = await t.createUser({ role: 'victim', displayName: 'Res Victim' })
})
after(async () => t?.db.close())

test('resolving the rescue resolves the incident, once, with an audit record', async () => {
  const { report, orderId } = await dispatched()
  assert.equal((await incidentOf(report)).status, 'open')
  const out = await rescue(report, orderId, 'res-field-rescued-1')
  assert.equal(out.ok, true, JSON.stringify(out))
  const [r] = await t.query('select status from public.sanket_reports where id = $1', [report])
  assert.equal(r.status, 'resolved')
  const inc = await incidentOf(report)
  assert.equal(inc.status, 'resolved')
  assert.ok(inc.resolved_at)
  const audits = await t.query(`select changed_fields from public.audit_records where action = 'niriksha_incident_resolved' and entity_id = $1`, [inc.id])
  assert.equal(audits.length, 1)
  assert.equal(audits[0].changed_fields.primaryReportId, report)
  const members = await t.query('select count(*)::int as n from public.niriksha_incident_reports where incident_id = $1 and ended_at is null', [inc.id])
  assert.equal(members[0].n, 1, 'members and history are kept')
})

test('a resolved incident refuses priority changes, new reports and agent actions on it', async () => {
  const { report, orderId, loc } = await dispatched()
  const openBefore = (await ok(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents.open
  await rescue(report, orderId, 'res-field-rescued-2')
  const openAfter = (await ok(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents.open
  assert.equal(openAfter, openBefore - 1, 'the situation board stops counting it')
  const inc = await incidentOf(report)
  const pr = await ok(helper, 'niriksha_set_incident_priority', { p_incident_id: inc.id, p_priority: 'critical', p_reason: 'Testing a finished incident' })
  assert.equal(pr.code, 'incident_not_open')
  const [{ accepts }] = await t.query('select public.niriksha_incident_accepts_reports($1) as accepts', [inc.id])
  assert.equal(accepts, false)
  const later = await t.createReport(victim, { summary: `Family stuck on roof ${place}`, location: loc, reportedImpacts: { peopleTrapped: 3 } })
  const [{ m }] = await t.query('select public.niriksha_match_report($1) as m', [later])
  assert.notEqual(m.incidentId, inc.id, 'a new report never joins a resolved incident')
  const [{ g }] = await t.query(`select public.agent_check_guards('niriksha.replace_primary', $1, '{}'::jsonb, '{}'::jsonb) as g`, [inc.id])
  const guard = (Array.isArray(g) ? g : g.checks).find((c) => c.guard === 'incident_open')
  assert.equal(guard.result, 'fail', 'agent actions on the incident are blocked')
})

test('old records: listed by the backlog, changed only with confirmation and admin access', async () => {
  const { report, orderId } = await dispatched()
  await rescue(report, orderId, 'res-field-rescued-3')
  const inc = await incidentOf(report)
  // Recreate the pre-migration state: resolved report, incident still open.
  await t.query(`update public.niriksha_incidents set status = 'open', resolved_at = null where id = $1`, [inc.id])

  const [{ b }] = await t.query('select public.niriksha_resolved_incident_backlog() as b')
  assert.ok(b.some((x) => x.incidentId === inc.id && x.primaryReportId === report))
  const { error } = await t.rpc(helper, 'niriksha_mark_resolved_incidents', { p_confirm: 'mark resolved incidents' })
  assert.match(error?.message ?? '', /admin/i, 'helpers cannot run it')
  const dry = await ok(admin, 'niriksha_mark_resolved_incidents', { p_confirm: null })
  assert.equal(dry.code, 'not_confirmed')
  assert.equal((await incidentOf(report)).status, 'open', 'nothing changed without confirmation')
  const done = await ok(admin, 'niriksha_mark_resolved_incidents', { p_confirm: 'mark resolved incidents' })
  assert.ok(done.marked >= 1)
  const after = await incidentOf(report)
  assert.equal(after.status, 'resolved')
  assert.ok(after.resolved_at)
  const again = await ok(admin, 'niriksha_mark_resolved_incidents', { p_confirm: 'mark resolved incidents' })
  assert.equal(again.marked, 0, 'repeat-safe')
})

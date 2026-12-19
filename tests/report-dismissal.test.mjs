// Report dismissal (20261224000100): an administrator closes a citizen report that
// needs no response, with a category and reason, without inventing an assignment or
// a rescue. Admin only, idempotent, dataset checked, audited; waiting agent proposals
// are cancelled; the reporter is told it closed without a dispatch.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let citizen

const KOTA = { label: 'Near the temple', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069 }
const draft = (overrides = {}) => ({
  reportType: 'sos', category: 'flooding', urgency: 'high', location: KOTA, assistanceNeeds: ['rescue'],
  summary: 'Water rising inside the house', details: 'Three people on the first floor.',
  reporter: { name: 'Public Reporter', phone: '+919000000123', contactPreference: 'phone' }, ...overrides,
})

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const submit = (userId, key, report = draft()) =>
  ok(userId, 'ops_submit_report', { p_idempotency_key: key, p_report: report, p_simulation_run_id: null })
const dismiss = (userId, key, reportId, category = 'test_record', reason = 'Staging test report, not an emergency', mode = 'live_demo') =>
  ok(userId, 'ops_dismiss_report', { p_idempotency_key: key, p_report_id: reportId, p_category: category, p_reason: reason, p_dataset_mode: mode })
const count = async (sql, params) => (await t.query(sql, params))[0].n
const statusOf = async (id) => (await t.query(`select status::text s from public.sanket_reports where id = $1`, [id]))[0].s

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
const runWorker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'dismissal-worker', log: () => {} })
async function newIncident(reportId) {
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [reportId])
  assert.equal(r.ok, true, `new incident for ${reportId}: ${JSON.stringify(r)}`)
}
const incidentOf = async (reportId) =>
  (await t.query(`select incident_id, role from public.niriksha_incident_reports where report_id = $1 and ended_at is null`, [reportId]))[0]

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Dismissal Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen With Account' })
})

after(async () => t?.db.close())

test('only an administrator can dismiss; invalid input stores no receipt; dispatched reports are refused', async () => {
  const anon = await t.createUser({ anonymous: true })
  const sent = await submit(anon, 'dismiss-refusals-0001')

  for (const [who, label] of [[helper, 'helper'], [citizen, 'citizen'], [anon, 'anonymous reporter']]) {
    const r = await dismiss(who, `dismiss-by-${label}`, sent.reportId)
    assert.equal(r.code, 'forbidden', `${label} is refused`)
  }
  const { error: anonRole } = await t.rpc(null, 'ops_dismiss_report',
    { p_idempotency_key: 'k-anon-role', p_report_id: sent.reportId, p_category: 'test_record', p_reason: 'xxxxx' }, 'anon')
  assert.ok(anonRole, 'the anon API role cannot execute it')

  assert.equal((await dismiss(admin, 'dismiss-bad-cat', sent.reportId, 'spam')).code, 'invalid_input')
  assert.equal((await dismiss(admin, 'dismiss-bad-reason', sent.reportId, 'test_record', ' no ')).code, 'invalid_input')
  assert.equal(await count(`select count(*)::int n from public.ops_mutation_receipts where idempotency_key like 'dismiss-bad-%'`), 0)
  assert.equal((await dismiss(admin, 'dismiss-missing', 'SNK-9999')).code, 'report_not_found')
  assert.equal(await statusOf(sent.reportId), 'submitted', 'nothing changed')

  // A report with an approved dispatch is never dismissed.
  await t.moveReportToReview(admin, sent.reportId)
  await t.verifyReport(admin, sent.reportId)
  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', {
    p_idempotency_key: `dispatch-${sent.reportId}`, p_incident_id: sent.reportId, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: 'live_demo',
  })
  assert.equal(d.ok, true, JSON.stringify(d))
  const refused = await dismiss(admin, 'dismiss-dispatched', sent.reportId)
  assert.equal(refused.code, 'has_active_dispatch')
  assert.notEqual(await statusOf(sent.reportId), 'closed')
})

test('a report in no incident is dismissed: closed, recorded, proposals cancelled, reporter told honestly', async () => {
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  const anon = await t.createUser({ anonymous: true })
  const sent = await submit(anon, 'dismiss-loose-0001', draft({ summary: 'Rate limit probe at Kota', location: { ...KOTA, latitude: 13.6, longitude: 74.9 } }))
  await runWorker()
  const waiting = await t.query(`select id from public.agent_actions where target_id = $1 and status in ('awaiting_approval', 'escalated')`, [sent.reportId])
  assert.ok(waiting.length >= 1, 'NIRIKSHA left a proposal waiting for a person')
  assert.equal(await incidentOf(sent.reportId), undefined, 'not placed in an incident yet')

  const loose = await ok(admin, 'ops_reports_without_incident', { p_dataset_mode: 'live_demo' })
  const listed = loose.find((r) => r.id === sent.reportId)
  assert.ok(listed, 'listed as a report in no incident')
  assert.equal(listed.unverifiedIdentity, true)
  assert.equal((await ok(helper, 'ops_reports_without_incident', { p_dataset_mode: 'live_demo' })).some((r) => r.id === sent.reportId), true, 'helpers can see the list')

  const reason = 'Rate-limit probe from the staging check'
  const done = await dismiss(admin, 'dismiss-loose-key', sent.reportId, 'test_record', reason)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.deepEqual([done.status, done.incidentClosed, done.cancelledActions], ['closed', false, waiting.length])
  assert.equal(await statusOf(sent.reportId), 'closed')
  assert.equal(await count(`select count(*)::int n from public.agent_actions where target_id = $1 and status in ('awaiting_approval', 'escalated')`, [sent.reportId]), 0)
  assert.equal(await count(`select count(*)::int n from public.agent_actions where target_id = $1 and status = 'cancelled' and decided_by = $2`, [sent.reportId, admin]), waiting.length)
  assert.equal(await count(`select count(*)::int n from public.sanket_report_assignments where report_id = $1`, [sent.reportId]), 0, 'no assignment was invented')
  assert.equal(await count(`select count(*)::int n from public.sena_dispatch_orders where incident_id = $1`, [sent.reportId]), 0, 'no dispatch was invented')

  const [history] = await t.query(`select from_status::text f, to_status::text s, note from public.sanket_report_status_history where report_id = $1 order by created_at desc, id desc limit 1`, [sent.reportId])
  assert.deepEqual([history.f, history.s], ['submitted', 'closed'])
  assert.match(history.note, /without a dispatch: it was a test report/)
  assert.ok(!history.note.includes(reason), 'the internal reason is not in the reporter-visible history')
  const [audit] = await t.query(`select actor_id, changed_fields from public.audit_records where entity_id = $1 and action = 'report_dismissed'`, [sent.reportId])
  assert.equal(audit.actor_id, admin)
  assert.equal(audit.changed_fields.reason, reason)
  const [row] = await t.query(`select category, reason, previous_status::text p, dismissed_by from public.sanket_report_dismissals where report_id = $1`, [sent.reportId])
  assert.deepEqual([row.category, row.reason, row.p, row.dismissed_by], ['test_record', reason, 'submitted', admin])

  const replay = await dismiss(admin, 'dismiss-loose-key', sent.reportId, 'test_record', reason)
  assert.deepEqual([replay.ok, replay.replayed], [true, true], 'a retry replays the first answer')
  assert.equal((await dismiss(admin, 'dismiss-loose-again', sent.reportId)).code, 'already_dismissed')
  assert.equal(await count(`select count(*)::int n from public.audit_records where entity_id = $1 and action = 'report_dismissed'`, [sent.reportId]), 1)
  assert.ok(!(await ok(admin, 'ops_reports_without_incident', { p_dataset_mode: 'live_demo' })).some((r) => r.id === sent.reportId))
  assert.ok(!(await ok(admin, 'ops_unverified_report_ids', {})).includes(sent.reportId))

  const mine = (await ok(anon, 'companion_my_reports', {})).find((r) => r.id === sent.reportId)
  assert.equal(mine.status, 'closed')
  assert.equal(mine.dismissal.category, 'test_record')
  assert.equal(mine.dismissal.message, 'it was a test report')
  assert.equal(mine.response, null, 'no response is shown')
  assert.ok(!JSON.stringify(mine).includes(reason), 'the reporter never sees the internal reason')
})

test('incidents: the only report closes its incident; a primary with linked reports is refused; a linked report is dismissed', async () => {
  // The only report of an incident.
  const solo = await t.createReport(citizen, { summary: 'Flooded courtyard at Karkala', location: { label: 'Market road', locality: 'Karkala', taluk: 'Karkala', district: 'Udupi', latitude: 13.2140, longitude: 74.9930 } })
  await newIncident(solo)
  const soloIncident = (await incidentOf(solo)).incident_id
  const done = await dismiss(admin, 'dismiss-solo', solo, 'duplicate', 'Same family already reported by phone')
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.deepEqual([done.incidentId, done.incidentClosed], [soloIncident, true])
  assert.equal((await t.query(`select status from public.niriksha_incidents where id = $1`, [soloIncident]))[0].status, 'closed')
  assert.equal(await count(`select count(*)::int n from public.agent_events where event_type = 'incident.primary_review_needed' and aggregate_id = $1`, [soloIncident]), 0,
    'no primary review is requested for an incident that closed with its report')

  // A primary with a linked report.
  const HEBRI = { label: 'Bus stand', locality: 'Hebri', taluk: 'Hebri', district: 'Udupi', latitude: 13.4630, longitude: 74.9870 }
  const primary = await t.createReport(citizen, { summary: 'Water entering houses near Hebri bus stand', location: HEBRI })
  await newIncident(primary)
  const incident = (await incidentOf(primary)).incident_id
  const linked = await t.createReport(citizen, { summary: 'Water entering houses near Hebri bus stand', location: HEBRI })
  const plan = (await t.query('select public.niriksha_match_report($1) as m', [linked]))[0].m
  assert.equal(plan.decision, 'link', JSON.stringify(plan))
  await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'link', $2)`, [linked, plan.incidentId])
  assert.equal((await incidentOf(linked)).incident_id, incident)

  const refused = await dismiss(admin, 'dismiss-primary', primary, 'false_report', 'Could not reach the reporter')
  assert.equal(refused.code, 'primary_has_linked_reports')
  assert.equal(await statusOf(primary), 'submitted')

  const linkedDone = await dismiss(admin, 'dismiss-linked', linked, 'duplicate', 'Second report of the same house')
  assert.equal(linkedDone.ok, true, JSON.stringify(linkedDone))
  assert.deepEqual([linkedDone.incidentId, linkedDone.incidentClosed], [incident, false])
  assert.equal((await t.query(`select status from public.niriksha_incidents where id = $1`, [incident]))[0].status, 'open', 'the incident stays open')
  assert.equal(await statusOf(primary), 'submitted', 'the primary is untouched')
})

test('dataset isolation: a test fixture is not dismissed from the live screen', async () => {
  const fixture = await t.createReport(citizen, { summary: '[STG] dismissal fixture' })
  assert.equal((await dismiss(admin, 'dismiss-fixture-live', fixture)).code, 'dataset_mismatch')
  assert.ok(!(await ok(admin, 'ops_reports_without_incident', { p_dataset_mode: 'live_demo' })).some((r) => r.id === fixture))
  assert.ok((await ok(admin, 'ops_reports_without_incident', { p_dataset_mode: 'qa' })).some((r) => r.id === fixture))
  assert.equal((await dismiss(admin, 'dismiss-fixture-qa', fixture, 'test_record', 'QA cleanup of a fixture', 'qa')).ok, true)
})

test('the Command Centre quotes the reporter wording exactly as the server stores it', async () => {
  const { REPORTER_DISMISSAL_TEXT, DISMISSAL_CATEGORIES } = await import('../src/features/ops/model.ts')
  assert.deepEqual(DISMISSAL_CATEGORIES.map(([c]) => c).sort(), Object.keys(REPORTER_DISMISSAL_TEXT).sort())
  for (const [category, text] of Object.entries(REPORTER_DISMISSAL_TEXT)) {
    const [{ label }] = await t.query('select public.ops_dismissal_label($1) as label', [category])
    assert.equal(text, label, category)
  }
})

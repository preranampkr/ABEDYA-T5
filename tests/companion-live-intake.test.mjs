// Companion live intake (20261223000100): public reporting from anonymous sessions
// with database-enforced limits, anonymous sessions never gaining privileges,
// atomic responder claims on dispatched incidents, and field.reported events.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let otherHelper
let citizen

const KOTA = { label: 'Near the temple', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069 }

function draft(overrides = {}) {
  return {
    reportType: 'sos',
    category: 'flooding',
    urgency: 'high',
    location: KOTA,
    assistanceNeeds: ['rescue'],
    summary: 'Water rising inside the house',
    details: 'Three people on the first floor, the stairs are under water.',
    reporter: { name: 'Public Reporter', phone: '+919000000123', contactPreference: 'phone' },
    ...overrides,
  }
}

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const submit = (userId, key, report = draft()) =>
  ok(userId, 'ops_submit_report', { p_idempotency_key: key, p_report: report, p_simulation_run_id: null })
const claim = (userId, key, reportId) =>
  ok(userId, 'companion_claim_incident', { p_idempotency_key: key, p_report_id: reportId, p_dataset_mode: 'live_demo' })
const field = (userId, key, args) => ok(userId, 'ops_field_update', {
  p_idempotency_key: key, p_note: null, p_rescued_count: null, p_supplies: null,
  p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...args,
})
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
const runWorker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'intake-worker', log: () => {} })
const count = async (sql, params) => (await t.query(sql, params))[0].n

/** A report from an anonymous session, verified and dispatched by an administrator (no responder holds it). */
async function dispatchedByAdmin(reporter, key) {
  const sent = await submit(reporter, key)
  assert.equal(sent.ok, true, JSON.stringify(sent))
  await t.moveReportToReview(admin, sent.reportId)
  await t.verifyReport(admin, sent.reportId)
  const unit = await t.createUnit()
  const dispatch = await ok(admin, 'ops_dispatch', {
    p_idempotency_key: `dispatch-${sent.reportId}`, p_incident_id: sent.reportId, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: 'live_demo',
  })
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  return { report: sent.reportId, unit, orderId: dispatch.order.id }
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Intake Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  otherHelper = await t.createUser({ role: 'helper', displayName: 'Responder Divya' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen With Account' })
})

after(async () => t?.db.close())

test('an anonymous session submits a real report, labelled unverified, and NIRIKSHA receives it', async () => {
  const anon = await t.createUser({ anonymous: true })
  const sent = await submit(anon, 'anon-submit-0001')
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(sent.identity, 'unverified')
  assert.equal(sent.dataset, 'live')

  const again = await submit(anon, 'anon-submit-0001')
  assert.deepEqual([again.replayed, again.reportId], [true, sent.reportId], 'a retry replays; nothing is stored twice')
  assert.equal(await count(`select count(*)::int n from public.sanket_reports where owner_id = $1`, [anon]), 1)

  const [event] = await t.query(`select id, payload from public.agent_events where event_type = 'incident.reported' and aggregate_id = $1`, [sent.reportId])
  assert.ok(event, 'incident.reported was emitted')
  const tasks = await t.query(`select agent from public.agent_tasks where event_id = $1`, [event.id])
  assert.deepEqual(tasks.map((r) => r.agent), ['NIRIKSHA'])
  assert.equal(await count(`select count(*)::int n from public.audit_records where entity_id = $1 and action = 'report_created'`, [sent.reportId]), 1)

  const ids = await ok(helper, 'ops_unverified_report_ids', {})
  assert.ok(ids.includes(sent.reportId), 'the Command Centre can label it unverified')
  const fromAccount = await submit(citizen, 'acct-submit-0001')
  assert.equal(fromAccount.identity, 'account')
  assert.ok(!(await ok(helper, 'ops_unverified_report_ids', {})).includes(fromAccount.reportId))
})

test('anonymous reporters are rate limited in the database; a limited request stores no receipt', async () => {
  const anon = await t.createUser({ anonymous: true })
  for (let i = 1; i <= 3; i += 1) assert.equal((await submit(anon, `anon-rate-000${i}`, draft({ summary: `Report ${i}` }))).ok, true)
  const fourth = await submit(anon, 'anon-rate-0004', draft({ summary: 'Report 4' }))
  assert.deepEqual([fourth.ok, fourth.code], [false, 'rate_limited'])
  assert.equal(fourth.details.retryAfterSeconds, 900)
  assert.equal(await count(`select count(*)::int n from public.ops_mutation_receipts where idempotency_key = 'anon-rate-0004'`), 0)

  // The backstop catches a direct call that skips ops_submit_report.
  const direct = await t.rpc(anon, 'create_sanket_report', { p_report: draft({ summary: 'Direct call' }) })
  assert.match(direct.error?.message ?? '', /3 reports in the last 15 minutes/)

  // Once the window has passed, the same request goes through.
  await t.query(`update public.sanket_reports set created_at = created_at - interval '20 minutes' where owner_id = $1`, [anon])
  assert.equal((await submit(anon, 'anon-rate-0004', draft({ summary: 'Report 4' }))).ok, true)

  // Accounts with a verified identity keep the existing behaviour.
  for (let i = 1; i <= 4; i += 1) assert.equal((await submit(citizen, `acct-rate-000${i}`, draft({ summary: `Account report ${i}` }))).ok, true)
})

test('length limits and reserved labels hold for anonymous reporters, whatever their display name', async () => {
  const anon = await t.createUser({ anonymous: true, displayName: '[STG] pretend fixture' })
  const long = await submit(anon, 'anon-long-00001', draft({ summary: 'x'.repeat(301) }))
  assert.equal(long.code, 'invalid_report')
  assert.match(long.message, /too long/)
  const longName = await submit(anon, 'anon-long-00002', draft({ reporter: { name: 'n'.repeat(121), phone: '+919000000123', contactPreference: 'phone' } }))
  assert.match(longName.message, /Reporter details are too long/)
  const label = await submit(anon, 'anon-label-0001', draft({ summary: '[STG] hide me' }))
  assert.equal(label.code, 'reserved_label', 'an anonymous display name never unlocks test labels')
  const direct = await t.rpc(anon, 'create_sanket_report', { p_report: draft({ summary: '[STAGING TEST] direct' }) })
  assert.match(direct.error?.message ?? '', /reserved for test records/)
})

test('an anonymous session can never hold or request helper or administrator access', async () => {
  const anon = await t.createUser({ anonymous: true })
  await assert.rejects(
    t.query(`update public.user_profiles set role = 'helper' where id = $1`, [anon]),
    /Anonymous sessions cannot hold helper or administrator access/,
  )
  await assert.rejects(
    t.createUser({ anonymous: true, metadata: { requested_role: 'helper', organization: 'X', application_details: 'Y' } }),
    /Anonymous sessions cannot apply for helper access/,
  )
  for (const fn of ['companion_open_incidents', 'ops_unverified_report_ids', 'companion_my_assignments']) {
    const { error } = await t.rpc(anon, fn, fn === 'ops_unverified_report_ids' ? {} : { p_dataset_mode: 'live_demo' })
    assert.ok(error, `${fn} is refused to an anonymous citizen`)
  }
  const claimTry = await claim(anon, 'anon-claim-00001', 'SNK-0001')
  assert.equal(claimTry.code, 'forbidden')
  for (const fn of ['companion_open_incidents', 'companion_claim_incident', 'ops_unverified_report_ids']) {
    const { error } = await t.rpc(null, fn, {}, 'anon')
    assert.ok(error, `${fn} is refused to the anon role`)
  }
})

test('responders see dispatched incidents nobody holds and claim them atomically', async () => {
  const anon = await t.createUser({ anonymous: true })
  const { report, orderId } = await dispatchedByAdmin(anon, 'anon-claim-flow1')

  const open = await ok(helper, 'companion_open_incidents', { p_dataset_mode: 'live_demo' })
  const listed = open.find((i) => i.reportId === report)
  assert.ok(listed, 'an admin-dispatched incident is open to responders')
  assert.equal(listed.order.id, orderId)
  assert.equal('reporter' in listed, false, 'no reporter contact before a claim')

  const [a, b] = await Promise.all([claim(helper, 'claim-kiran-0001', report), claim(otherHelper, 'claim-divya-0001', report)])
  const winners = [a, b].filter((r) => r.ok)
  const losers = [a, b].filter((r) => !r.ok)
  assert.equal(winners.length, 1, 'exactly one simultaneous claim succeeds')
  assert.equal(losers[0].code, 'already_claimed')
  const winner = a.ok ? helper : otherHelper
  const loser = a.ok ? otherHelper : helper
  const loserKey = a.ok ? 'claim-divya-0001' : 'claim-kiran-0001'

  const replay = await claim(winner, a.ok ? 'claim-kiran-0001' : 'claim-divya-0001', report)
  assert.equal(replay.replayed, true)
  assert.equal((await claim(loser, loserKey, report)).code, 'already_claimed', 'the refusal replays too')
  assert.equal(await count(`select count(*)::int n from public.sanket_report_assignments where report_id = $1 and ended_at is null`, [report]), 1)
  assert.equal(await count(`select count(*)::int n from public.audit_records where entity_id = $1 and action = 'report_claimed'`, [report]), 1)
  assert.ok(!(await ok(loser, 'companion_open_incidents', { p_dataset_mode: 'live_demo' })).some((i) => i.reportId === report))

  const mine = await ok(winner, 'companion_my_assignments', { p_dataset_mode: 'live_demo' })
  assert.ok(mine.some((i) => i.reportId === report && i.order?.id === orderId), 'the claim shows in My assignments')

  const blocked = await field(winner, 'field-blocked-01', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'blocked', p_note: 'Bridge at Kota under water' })
  assert.equal(blocked.ok, true, JSON.stringify(blocked))
  const notMine = await field(loser, 'field-notmine-01', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'on_scene' })
  assert.equal(notMine.code, 'not_assigned')
  const invalid = await field(winner, 'field-nonote-001', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'blocked', p_note: '' })
  assert.equal(invalid.ok, false, 'blocked needs a note')
  const stale = await field(winner, 'field-stale-0001', { p_incident_id: report, p_expected_order_id: 'DSP-OLD', p_status: 'on_scene' })
  assert.equal(stale.code, 'stale_order')

  const [event] = await t.query(`select id, payload from public.agent_events where event_type = 'field.reported' and aggregate_id = $1`, [report])
  assert.ok(event, 'a field report emits field.reported')
  assert.deepEqual([event.payload.status, event.payload.blocked, event.payload.note], ['blocked', true, 'Bridge at Kota under water'])
  const agents = (await t.query(`select agent from public.agent_tasks where event_id = $1 order by agent`, [event.id])).map((r) => r.agent)
  assert.deepEqual(agents, ['RAKSHA', 'TATPAR'])
})

test('claims are refused without an approved dispatch, for administrators, and across datasets', async () => {
  const anon = await t.createUser({ anonymous: true })
  const sent = await submit(anon, 'anon-undispatch1')
  assert.equal((await claim(helper, 'claim-nodispatch', sent.reportId)).code, 'no_active_dispatch')
  assert.equal((await claim(admin, 'claim-admin-0001', sent.reportId)).code, 'forbidden')
  assert.equal((await claim(helper, 'claim-missing-01', 'SNK-9999')).code, 'incident_not_found')
  const { error } = await t.rpc(helper, 'companion_claim_incident', { p_idempotency_key: 'claim-badmode-1', p_report_id: sent.reportId, p_dataset_mode: 'everything' })
  assert.ok(error, 'an unknown dataset mode is refused')
})

test('field.reported: TATPAR proposes a reassessment and RAKSHA asks a person to review a blocked team', async () => {
  // Staging runs supervised: consequential actions wait for a person.
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  const anon = await t.createUser({ anonymous: true })
  const { report, orderId } = await dispatchedByAdmin(anon, 'anon-agents-0001')
  await runWorker()
  assert.equal((await claim(helper, 'claim-agents-001', report)).ok, true)

  const enRoute = await field(helper, 'field-agents-001', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'en_route' })
  assert.equal(enRoute.ok, true, JSON.stringify(enRoute))
  const blocked = await field(helper, 'field-agents-002', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'blocked', p_note: 'Landslide on the Kota road' })
  assert.equal(blocked.ok, true, JSON.stringify(blocked))
  await runWorker()

  const actions = await t.query(
    `select a.agent, a.action_type, a.status, a.rationale, a.args, e.payload ->> 'status' as field_status
       from public.agent_actions a
       join public.agent_tasks k on k.id = a.task_id
       join public.agent_events e on e.id = k.event_id
      where e.event_type = 'field.reported' and e.aggregate_id = $1
      order by a.agent`, [report])
  const tatpar = actions.filter((a) => a.agent === 'TATPAR')
  const raksha = actions.filter((a) => a.agent === 'RAKSHA')
  assert.deepEqual(tatpar.map((a) => a.field_status), ['blocked'], 'TATPAR ignores en route, reassesses on blocked')
  assert.equal(tatpar[0].action_type, 'tatpar.assess_incident')
  assert.match(tatpar[0].rationale, /Landslide on the Kota road/)
  // Only the blocked report (never en route): a review, plus an executable reassignment
  // recommendation (20270102000300); both wait for a person.
  assert.deepEqual(raksha.map((a) => a.field_status), ['blocked', 'blocked'], 'RAKSHA reacts only to the blocked report')
  assert.deepEqual(raksha.map((a) => a.action_type).sort(), ['raksha.reassign_unit', 'raksha.review_response'])
  for (const a of raksha) assert.ok(['awaiting_approval', 'escalated'].includes(a.status), `a person decides: ${a.status}`)
  const review = raksha.find((a) => a.action_type === 'raksha.review_response')
  assert.deepEqual([review.args.orderId, review.args.reason], [orderId, 'team_blocked'])
  assert.equal(raksha.find((a) => a.action_type === 'raksha.reassign_unit').args.expectedOrderId, orderId)

  const [order] = await t.query(`select status, unit_id from public.sena_dispatch_orders where id = $1`, [orderId])
  assert.equal(order.status, 'en_route', 'no agent changed the dispatch')

  // A worker replaying the same events creates nothing new.
  const before = await count(`select count(*)::int n from public.agent_actions`)
  await runWorker()
  assert.equal(await count(`select count(*)::int n from public.agent_actions`), before)
})

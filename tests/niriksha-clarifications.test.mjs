// NIRIKSHA asks instead of guessing (20270108000300_niriksha_clarifications.sql): on a contradiction,
// both reporters get one in-app question; answers reach the officer and change nothing else.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let helper
let alice
let bob
before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Duty Officer' })
  alice = await t.createUser({ displayName: 'Alice' })
  bob = await t.createUser({ displayName: 'Bob' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
})
after(async () => t?.db.close())

const agentDb = {
  async rpc(name, args) {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  },
}
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'clarify-worker', log: () => {} })
let n = 0
const submit = async (who, report, lat = 13.5) => {
  const { data, error } = await t.rpc(who, 'ops_submit_report', { p_idempotency_key: `clarify-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'],
    location: { label: 'Bridge', locality: 'Saligrama', taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: 74.7 },
    reporter: { name: 'R', phone: '+919800000080', contactPreference: 'phone' }, ...report } })
  assert.equal(error, null, error?.message)
  await worker()
  return data.reportId
}
const rpc = async (who, name, args = {}) => {
  const { data, error } = await t.rpc(who, name, args)
  if (error) throw new Error(error.message)
  return data
}

test('a contradiction asks both reporters one question; answers reach the officer and change nothing', async () => {
  const bus = await submit(alice, { urgency: 'critical', summary: 'Bus stranded on the flooded bridge with passengers', details: 'Twelve passengers inside a blue bus, engine stopped on the bridge.', reportedImpacts: { peopleTrapped: 12 } })
  const safe = await submit(bob, { urgency: 'low', assistanceNeeds: [], summary: 'Bus passengers have left the bridge, everyone is safe', details: 'Blue bus, engine stopped on the bridge. No one inside now.' }, 13.5003)
  const [cand] = await t.query(`select id, decision from public.niriksha_match_candidates where report_id = $1`, [safe])
  assert.equal(cand?.decision, 'pending', 'the contradiction went to a person')

  const aliceQs = await rpc(alice, 'companion_my_clarifications')
  const bobQs = await rpc(bob, 'companion_my_clarifications')
  assert.deepEqual(aliceQs.map((q) => [q.reportId, q.answer, q.open]), [[bus, null, true]])
  assert.deepEqual(bobQs.map((q) => [q.reportId, q.answer, q.open]), [[safe, null, true]])
  assert.match(aliceQs[0].question, /Are people still trapped there right now\?/)
  const kinds = await t.query(`select user_id, kind from public.citizen_notifications where kind = 'clarification' order by report_id`)
  assert.equal(kinds.length, 2, 'each reporter is told once, in the app')

  const membershipsBefore = await t.query(`select report_id, incident_id from public.niriksha_incident_reports where ended_at is null order by report_id`)
  const ordersBefore = await t.query(`select count(*)::int n from public.sena_dispatch_orders`)
  assert.equal((await rpc(alice, 'companion_answer_clarification', { p_id: aliceQs[0].id, p_answer: 'yes' })).ok, true)
  assert.equal((await rpc(bob, 'companion_answer_clarification', { p_id: bobQs[0].id, p_answer: 'unsure' })).ok, true)
  assert.equal((await rpc(bob, 'companion_answer_clarification', { p_id: aliceQs[0].id, p_answer: 'no' })).code, 'not_found', 'nobody answers for someone else')
  assert.equal((await rpc(alice, 'companion_answer_clarification', { p_id: aliceQs[0].id, p_answer: 'maybe' })).code, 'invalid_answer')

  const seen = await rpc(helper, 'niriksha_candidate_clarifications', { p_candidate_id: cand.id })
  assert.deepEqual(seen.map((q) => [q.reportId, q.answer]).sort(), [[bus, 'yes'], [safe, 'unsure']].sort())
  assert.equal(JSON.stringify(seen).includes('+91'), false, 'no contact details reach the officer view')
  assert.deepEqual(await t.query(`select report_id, incident_id from public.niriksha_incident_reports where ended_at is null order by report_id`), membershipsBefore, 'answers never link or unlink')
  assert.deepEqual(await t.query(`select count(*)::int n from public.sena_dispatch_orders`), ordersBefore, 'answers never send or recall a team')
  const [{ c: audits }] = await t.query(`select count(*)::int c from public.audit_records where action = 'niriksha_clarification_answered'`)
  assert.equal(audits, 2)

  await t.query(`update public.niriksha_match_candidates set decision = 'rejected', reviewed_at = now(), reviewed_by = $2 where id = $1`, [cand.id, helper])
  assert.equal((await rpc(alice, 'companion_answer_clarification', { p_id: aliceQs[0].id, p_answer: 'no' })).code, 'closed', 'after a person decides, the answer is final')
  assert.equal((await rpc(alice, 'companion_my_clarifications'))[0].open, false)
})

test('an ordinary duplicate asks nobody, and the officer view and table are closed to others', async () => {
  const a = await submit(alice, { summary: 'Family on roof near the temple tank', details: 'Behind the temple tank, blue gate.', reportedImpacts: { peopleTrapped: 3 } }, 14.2)
  await submit(bob, { summary: 'Family stuck on the roof behind the temple tank', details: 'Blue gate near the temple tank.', reportedImpacts: { peopleTrapped: 3 } }, 14.2002)
  const [{ c }] = await t.query(`select count(*)::int c from public.niriksha_clarifications q join public.sanket_reports r on r.id = q.report_id where r.latitude = 14.2 or q.report_id = $1`, [a])
  assert.equal(c, 0)
  await assert.rejects(() => rpc(alice, 'niriksha_candidate_clarifications', { p_candidate_id: 1 }), /helper access/)
  await assert.rejects(() => rpc(helper, 'companion_my_clarifications'), /citizen account/)
  const { error } = await t.rpc(alice, 'niriksha_ask_on_contradiction', {})
  assert.ok(error, 'the trigger function is not callable')
  const direct = await t.query(`select has_table_privilege('authenticated', 'public.niriksha_clarifications', 'select') s, has_table_privilege('anon', 'public.niriksha_clarifications', 'select') a`)
  assert.deepEqual(direct, [{ s: false, a: false }])
})

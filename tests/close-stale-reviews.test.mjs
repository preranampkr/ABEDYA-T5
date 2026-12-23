// Closed reports and incidents leave no work behind (20270109000400_close_stale_reviews.sql):
// pending match reviews close with a note, a closed report cannot be unlinked into a new incident,
// and a primary can be dismissed once its linked reports are all closed.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let alice
let bob
before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Admin' })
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'stale-review-worker', log: () => {} })
let n = 0
const submit = async (who, report, lat) => {
  const { data, error } = await t.rpc(who, 'ops_submit_report', { p_idempotency_key: `stale-review-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'],
    location: { label: 'Temple', locality: 'Kota', taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: 74.7 },
    reporter: { name: 'R', phone: '+919800000081', contactPreference: 'phone' }, ...report } })
  assert.equal(error, null, error?.message)
  await worker()
  return data.reportId
}
const call = async (who, name, args) => {
  const { data, error } = await t.rpc(who, name, args)
  if (error) throw new Error(error.message)
  return data
}
const dismiss = (reportId, key) => call(admin, 'ops_dismiss_report', { p_idempotency_key: key, p_report_id: reportId, p_category: 'test_record', p_reason: 'Practice take, not real', p_dataset_mode: 'live_demo' })
const reviewOf = async (reportId) => (await t.query(`select decision, reviewed_at is not null as reviewed, review_note from public.niriksha_match_candidates where report_id = $1`, [reportId]))[0]
const incidentOf = async (reportId) => (await t.query(`select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null`, [reportId]))[0]?.incident_id

const trapped = { urgency: 'critical', summary: 'Bus stranded on the flooded bridge with passengers', details: 'Twelve passengers inside a blue bus, engine stopped on the bridge.', reportedImpacts: { peopleTrapped: 12 } }
const safe = { urgency: 'low', assistanceNeeds: [], summary: 'Bus passengers have left the bridge, everyone is safe', details: 'Blue bus, engine stopped on the bridge. No one inside now.' }

test('dismissing a report closes its pending review, with a note, and its questions stop being open', async () => {
  const bus = await submit(alice, trapped, 13.5)
  const ok = await submit(bob, safe, 13.5003)
  assert.equal((await reviewOf(ok)).decision, 'pending', 'the contradiction is waiting for a person')
  assert.equal((await call(bob, 'companion_my_clarifications', {}))[0].open, true)

  const res = await dismiss(ok, 'stale-dismiss-1')
  assert.equal(res.ok, true, JSON.stringify(res))
  const review = await reviewOf(ok)
  assert.deepEqual([review.decision, review.reviewed], ['rejected', true])
  assert.match(review.review_note, new RegExp(`Closed automatically: report ${ok} was closed before a person decided\\. Nothing was merged\\.`))
  assert.equal(await incidentOf(bus) !== undefined, true, 'the other report keeps its incident')
  assert.equal((await call(alice, 'companion_my_clarifications', {})).find((q) => q.reportId === bus).open, false, 'no open question about a closed review')
})

test('closing an incident closes the reviews waiting on it', async () => {
  const bus = await submit(alice, trapped, 13.9)
  const ok = await submit(bob, safe, 13.9003)
  const incident = await incidentOf(bus)
  assert.equal((await reviewOf(ok)).decision, 'pending')

  const res = await dismiss(bus, 'stale-dismiss-2')
  assert.equal(res.incidentClosed, true, JSON.stringify(res))
  const review = await reviewOf(ok)
  assert.equal(review.decision, 'rejected')
  assert.match(review.review_note, new RegExp(`incident ${incident} was closed`))
  assert.equal((await t.query(`select status from public.sanket_reports where id = $1`, [ok]))[0].status, 'submitted', 'the other report itself is untouched')
})

test('a closed report cannot be unlinked into a new incident; the primary can then be dismissed', async () => {
  const text = { summary: 'Water entering the house near Kota temple, 4 people trapped on the roof', details: 'Kota temple road, family of four on the roof.', reportedImpacts: { peopleTrapped: 4 } }
  const first = await submit(alice, text, 14.3)
  const second = await submit(bob, { ...text, summary: '4 people trapped on a roof near Kota temple, water rising' }, 14.3001)
  const incident = await incidentOf(first)
  assert.equal(await incidentOf(second), incident, 'the duplicate was joined')

  assert.equal((await dismiss(second, 'stale-dismiss-3')).ok, true)
  const before = Number((await t.query(`select count(*) as n from public.niriksha_incidents`))[0].n)
  const unlink = await call(admin, 'niriksha_unlink_report', { p_report_id: second, p_reason: 'Practice take, already dismissed' })
  assert.equal(unlink.code, 'report_closed')
  assert.equal(Number((await t.query(`select count(*) as n from public.niriksha_incidents`))[0].n), before, 'no incident was opened')

  const res = await dismiss(first, 'stale-dismiss-4')
  assert.deepEqual([res.ok, res.incidentClosed], [true, true], JSON.stringify(res))
  assert.equal((await t.query(`select status from public.niriksha_incidents where id = $1`, [incident]))[0].status, 'closed')
})

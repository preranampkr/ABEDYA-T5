// Responder evidence view (20270102000600): read-only, for the assigned responder or an admin,
// with verification state, contradictions and unconfirmed claims, and no reporter contact details.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let helper
let otherHelper
let admin
let victim
let victim2
let anon

const LOC = { label: 'Gangolli jetty', locality: 'Gangolli', taluk: 'Kundapura', district: 'Udupi', latitude: 13.65, longitude: 74.67 }
const evidence = (user, report, mode = 'live_demo') => t.rpc(user, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: mode })

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}

before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Responder One' })
  otherHelper = await t.createUser({ role: 'helper', displayName: 'Responder Two' })
  admin = await t.createUser({ role: 'admin', displayName: 'Admin' })
  victim = await t.createUser({ role: 'victim', displayName: 'Lakshmi Private-Name' })
  victim2 = await t.createUser({ role: 'victim', displayName: 'Second Reporter' })
  anon = await t.createUser({ role: 'victim', anonymous: true })
})
after(async () => t?.db.close())

test('only the assigned responder (or an admin) can read it; the dataset must match', async () => {
  const report = await t.createReport(victim, { summary: 'Family trapped near Gangolli jetty', location: LOC, reportedImpacts: { peopleTrapped: 4 } })
  await t.moveReportToReview(helper, report)
  await ok(helper, 'assign_sanket_report', { p_report_id: report, p_helper_id: helper, p_note: 'Taking this one' })

  const mine = await ok(helper, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: 'live_demo' })
  assert.equal(mine.ok, true)
  assert.equal((await ok(admin, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: 'live_demo' })).ok, true)
  const other = await ok(otherHelper, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: 'live_demo' })
  assert.equal(other.code, 'not_assigned')
  const { error } = await evidence(victim, report)
  assert.match(error?.message ?? '', /responder access/i, 'citizens cannot read it')
  const wrong = await ok(helper, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: 'replay' })
  assert.equal(wrong.code, 'dataset_mismatch')
  assert.equal((await ok(helper, 'companion_incident_evidence', { p_report_id: 'SNK-NOPE', p_dataset_mode: 'live_demo' })).code, 'incident_not_found')
})

test('unverified report: says so and asks to confirm on arrival; no names, phones or account ids', async () => {
  const report = await t.createReport(anon, { summary: 'People stuck at Gangolli school', location: LOC, reportedImpacts: { peopleTrapped: 2 } })
  await t.moveReportToReview(helper, report)
  await ok(helper, 'assign_sanket_report', { p_report_id: report, p_helper_id: helper, p_note: 'Taking this one' })
  const e = await ok(helper, 'companion_incident_evidence', { p_report_id: report, p_dataset_mode: 'live_demo' })
  assert.equal(e.report.verification, 'unverified')
  assert.equal(e.report.identityUnverified, true)
  assert.ok(e.checks.some((c) => /confirm on arrival/.test(c)))
  assert.ok(e.checks.some((c) => /identity is not verified/.test(c)))
  const text = JSON.stringify(e)
  for (const forbidden of ['owner', 'phone', 'email', 'Private-Name', anon]) assert.ok(!text.includes(forbidden), `must not include ${forbidden}`)
})

test('contradictions from linked and waiting reports are listed; read-only', async () => {
  const a = await t.createReport(victim, { summary: 'Family trapped at Gangolli harbour', location: LOC, reportedImpacts: { peopleTrapped: 4 } })
  await t.moveReportToReview(helper, a)
  await t.verifyReport(helper, a)
  await ok(helper, 'assign_sanket_report', { p_report_id: a, p_helper_id: helper, p_note: 'Taking this one' })
  await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'test', $1, 'new', null)`, [a])
  // A second reporter at the same place says nobody is trapped: NIRIKSHA holds it for review.
  const b = await t.createReport(victim2, { summary: 'Family at Gangolli harbour', details: 'Nobody is trapped, all evacuated.', location: LOC, reportedImpacts: { peopleTrapped: 0 } })
  const [{ m }] = await t.query('select public.niriksha_match_report($1) as m', [b])
  assert.notEqual(m.decision, 'link')
  await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'test', $1, $2, $3)`, [b, m.decision, m.decision === 'review' ? m.incidentId : null]).catch(() => {})
  const pending = await t.query(`select count(*)::int as n from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])

  const before = await t.query('select count(*)::int as n from public.niriksha_incident_pictures')
  const e = await ok(helper, 'companion_incident_evidence', { p_report_id: a, p_dataset_mode: 'live_demo' })
  assert.equal(e.report.verification, 'verified')
  assert.ok(!e.checks.some((c) => /confirm on arrival/.test(c)), 'a verified report is not flagged as unverified')
  assert.ok(e.picture, 'NIRIKSHA picture included')
  assert.equal(pending[0].n, 1, 'the contradicting report waits for a match review')
  assert.ok(e.checks.some((c) => /^Waiting for review: .*trapped/i.test(c)), JSON.stringify(e.checks))
  const after = await t.query('select count(*)::int as n from public.niriksha_incident_pictures')
  assert.equal(after[0].n, before[0].n, 'reading does not write')
})

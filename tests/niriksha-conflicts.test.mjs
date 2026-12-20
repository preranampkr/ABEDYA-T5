// NIRIKSHA conflict analysis (20261229000100): structured comparison of related reports,
// an auditable incident picture, and no automatic link across a life-safety contradiction.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
const citizens = []

let place = 0
function spot() {
  place += 1
  return { label: 'Test', locality: `Ward ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 12.0 + place * 0.25, longitude: 75.2 }
}
async function report(owner, location, { summary = 'Water entering homes near the old mill', details = 'Ground floor flooded.', trapped = null, injured = null, urgency = 'high', needs = ['rescue'] } = {}) {
  return t.createReport(owner, {
    summary, details, urgency, location, assistanceNeeds: needs,
    reportedImpacts: { peopleTrapped: trapped, reportedInjuries: injured },
  })
}
const compare = async (a, b) => (await t.query('select public.niriksha_compare_reports($1, $2) as c', [a, b]))[0].c
const match = async (id) => (await t.query('select public.niriksha_match_report($1) as m', [id]))[0].m
const consolidate = async (id, decision, incident = null) =>
  (await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, $2, $3) as r`, [id, decision, incident]))[0].r
const pictures = async (incident) => t.query('select id, cause, picture from public.niriksha_incident_pictures where incident_id = $1 order by id', [incident])
const latest = async (incident) => (await pictures(incident)).at(-1)?.picture

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Conflict Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  for (let i = 0; i < 4; i++) citizens.push(await t.createUser({ role: 'victim', displayName: `Reporter ${i}` }))
})
after(async () => t?.db.close())

test('two reports are compared field by field; differences carry each report\'s value', async () => {
  const at = spot()
  const a = await report(citizens[0], at, { trapped: 0, injured: 1, urgency: 'critical' })
  const b = await report(citizens[1], at, { trapped: 5, injured: 1, urgency: 'low' })
  const c = await compare(a, b)
  assert.equal(c.hard, 1)
  const trapped = c.conflicts.find((x) => x.field === 'people trapped')
  assert.equal(trapped.severity, 'hard')
  assert.match(trapped.statement, new RegExp(`${a} reports no people trapped; ${b} reports 5`))
  assert.deepEqual(trapped.values.map((v) => v.value), [0, 5])
  assert.ok(c.conflicts.some((x) => x.field === 'urgency' && x.severity === 'soft'))
  assert.ok(c.agreements.some((s) => /both report 1 injured people/.test(s)))

  const d = await report(citizens[2], at, { trapped: 3 })
  const e = await report(citizens[3], at, { trapped: 12 })
  const counts = await compare(d, e)
  assert.deepEqual([counts.hard, counts.soft], [0, 1], 'very different counts disagree but are not a contradiction')
  const close = await compare(d, await report(citizens[0], at, { trapped: 4 }))
  assert.equal(close.conflicts.length, 0, 'similar counts agree')

  const safe = await report(citizens[0], at, { details: 'Everyone is safe, we left an hour ago.' })
  const phrase = (await compare(safe, e)).conflicts.find((x) => x.severity === 'hard')
  assert.match(phrase.statement, /says "everyone is safe"; .* reports 12 people trapped/)
})

test('a would-be automatic link that contradicts the incident is kept for a person to review', async () => {
  const at = spot()
  const first = await report(citizens[0], at, { trapped: 4 })
  const created = await consolidate(first, 'new')
  assert.equal(created.ok, true, JSON.stringify(created))

  const agreeing = await report(citizens[1], at, { trapped: 4 })
  const plain = await match(agreeing)
  assert.equal(plain.decision, 'link', 'consistent nearby report still links automatically')
  assert.equal(plain.contradicted, false)

  const contradicting = await report(citizens[2], at, { trapped: 0, details: 'Ground floor flooded. Nobody is trapped, all evacuated.' })
  const m = await match(contradicting)
  assert.equal(m.decision, 'review', JSON.stringify(m))
  assert.equal(m.contradicted, true)
  assert.ok(m.candidates[0].reasons.some((r) => /conflicting details, kept for review/.test(r)))

  const r = await consolidate(contradicting, 'review')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.notEqual(r.incidentId, created.incidentId, 'kept separate')
  const [cand] = await t.query(`select id, reasons from public.niriksha_match_candidates where report_id = $1`, [contradicting])
  assert.ok(cand.reasons.some((x) => /conflicting details/.test(x)), 'the reason is recorded with the review')

  const forStaff = await t.rpc(helper, 'niriksha_candidate_comparison', { p_candidate_id: cand.id })
  assert.equal(forStaff.error, null)
  assert.ok(forStaff.data.incidentConflicts.length >= 1)
  assert.ok((await t.rpc(citizens[3], 'niriksha_candidate_comparison', { p_candidate_id: cand.id })).error, 'citizens cannot see it')
  assert.ok((await t.rpc(null, 'niriksha_compare_reports', { p_a: first, p_b: contradicting }, 'authenticated')).error, 'internal function is not exposed')

  // The person decides: merging records the contradiction in the incident picture.
  const merged = await t.rpc(helper, 'niriksha_confirm_match', { p_candidate_id: cand.id, p_note: 'Same house; neighbour left before the water rose' })
  assert.equal(merged.error, null)
  assert.equal(merged.data.ok, true, JSON.stringify(merged.data))
  const pic = await latest(created.incidentId)
  assert.ok(pic.conflicts.some((x) => x.severity === 'hard'), 'the contradiction is kept, not discarded')
  assert.equal(pic.reviewRequired, true)
  assert.ok(pic.reviewReasons.includes('Reports contradict each other on a life-safety fact'))
  assert.match(pic.summary, /Reports disagree on people trapped \(0 to 4\); this must be checked/)
})

test('the incident picture separates corroborated, conflicting, unverified and missing information', async () => {
  const at = spot()
  const a = await report(citizens[0], at, { trapped: 3, needs: ['rescue', 'medical'] })
  const inc = (await consolidate(a, 'new')).incidentId
  const b = await report(citizens[1], at, { trapped: 12, needs: ['rescue'] })
  const mb = await match(b)
  assert.equal(mb.decision, 'link', 'a count disagreement alone does not block linking')
  await consolidate(b, 'link', inc)

  const history = await pictures(inc)
  assert.ok(history.length >= 2, 'a picture per change')
  const pic = history.at(-1).picture
  assert.deepEqual([pic.reportCount, pic.reporterCount], [2, 2])
  assert.deepEqual(pic.reports.map((r) => r.reportId), [a, b])
  assert.equal(pic.reports[0].role, 'primary')
  assert.ok(pic.reports[1].whyLinked.length > 0, 'why each report was linked')
  assert.ok(pic.corroborated.some((c) => c.fact === 'people trapped' && c.reporters === 2))
  assert.ok(pic.corroborated.some((c) => c.fact === 'need: rescue'))
  assert.ok(pic.conflicts.some((c) => c.field === 'people trapped' && c.severity === 'soft'))
  assert.ok(pic.unverifiedClaims.some((c) => c.claim === 'need: medical' && c.reports[0] === a))
  assert.ok(pic.missing.includes('No report says whether vulnerable people are present'))
  assert.ok(pic.commonFindings.some((s) => /Every report mentions a need for rescue/.test(s)))
  assert.match(pic.summary, /^2 reports from 2 reporters about flooding/)
  assert.match(pic.summary, /Reports disagree on people trapped \(3 to 12\)/)
  assert.ok(!/\b7\b|\b7\.5\b/.test(pic.summary), 'counts are never averaged or invented')
  const deltas = pic.confidence.factors.map((f) => f.factor)
  assert.ok(deltas.includes('independent reporters') && deltas.includes('other disagreements'))
  assert.equal(pic.reviewRequired, true)

  const before = (await pictures(inc)).length
  await t.query(`select public.niriksha_record_picture($1, 'no change')`, [inc])
  assert.equal((await pictures(inc)).length, before, 'unchanged pictures are not repeated')
  await t.moveReportToReview(admin, a)
  await t.verifyReport(admin, a)
  const verified = await pictures(inc)
  assert.equal(verified.length, before + 1)
  assert.equal(verified.at(-1).cause, 'verification_verified')
  assert.ok(verified.at(-1).picture.confidence.factors.some((f) => f.factor === 'primary verified'))

  await assert.rejects(t.query('update public.niriksha_incident_pictures set cause = $1 where incident_id = $2', ['x', inc]), /append-only/)
  const staffRows = await t.asRole('authenticated', helper, (tx) => tx.query('select count(*)::int n from public.niriksha_incident_pictures where incident_id = $1', [inc]))
  assert.ok(staffRows.rows[0].n > 0, 'staff can read the history')
  const citizenRows = await t.asRole('authenticated', citizens[0], (tx) => tx.query('select count(*)::int n from public.niriksha_incident_pictures'))
  assert.equal(citizenRows.rows[0].n, 0, 'citizens cannot')
})

test("NIRIKSHA's proposal names the contradictions it kept for review", async () => {
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  const at = spot()
  const first = await report(citizens[0], at, { trapped: 6 })
  assert.equal((await consolidate(first, 'new')).ok, true)
  const second = await report(citizens[1], at, { trapped: 0, details: 'No one is trapped here.' })
  const db = { rpc: async (name, args) => {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${x}"`).join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  } }
  await runUntilIdle({ db, composer: templateComposer, worker: 'conflict-worker', log: () => {} })
  const [proposal] = await t.query(`select args, rationale from public.agent_actions where target_id = $1 and action_type = 'niriksha.consolidate_report'`, [second])
  assert.equal(proposal.args.decision, 'review')
  assert.match(proposal.rationale, /Conflicting details: .*reports no people trapped/)
})

test('a contradicting report waiting for review is named in the incident summary until a person decides', async () => {
  const at = spot()
  const a = await report(citizens[0], at, { trapped: 4 })
  const inc = (await consolidate(a, 'new')).incidentId
  assert.match((await latest(inc)).summary, /No conflicting details found\.$/)

  const b = await report(citizens[1], at, { trapped: 0, details: 'Ground floor flooded. Nobody is trapped, all evacuated.' })
  assert.equal((await consolidate(b, 'review')).ok, true)
  const waiting = await latest(inc)
  assert.equal(waiting.pendingReviews.length, 1)
  assert.equal(waiting.pendingReviews[0].reportId, b)
  assert.equal(waiting.pendingReviews[0].contradicts, true)
  assert.ok(!/No conflicting details found/.test(waiting.summary), 'never "no conflicts" while a contradiction waits')
  assert.match(waiting.summary, new RegExp(`The reports in this incident agree with each other\\. 1 related report is waiting for review and contradicts this incident: .*${b} reports no people trapped; ${a} reports 4`))
  assert.ok(waiting.reviewReasons.includes('A related report waiting for review contradicts this incident'))
  assert.ok(waiting.confidence.factors.some((f) => f.factor === 'contradicting report awaiting review' && f.delta === -0.1))
  assert.equal(waiting.reviewRequired, true)

  const [cand] = await t.query('select id from public.niriksha_match_candidates where report_id = $1', [b])
  const decided = await t.rpc(helper, 'niriksha_reject_match', { p_candidate_id: cand.id, p_note: 'Different houses on the same road' })
  assert.equal(decided.error, null)
  const after = await latest(inc)
  assert.deepEqual(after.pendingReviews, [])
  assert.match(after.summary, /No conflicting details found\.$/, 'once decided, the incident is described on its own reports again')
})

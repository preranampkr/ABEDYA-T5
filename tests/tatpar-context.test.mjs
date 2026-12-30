// TATPAR context-aware triage (medha-rules-v3, 20270102000400): report-text hazards, people at
// risk across linked reports (highest, never summed, disagreement shown), NIRIKSHA conflicts
// lowering confidence and requiring review, v2/v3 comparison, and reassessing the primary when
// a linked report changes it.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let helper
let citizen
const reporters = []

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
let place = 0
const spot = () => { place += 1; return { label: 'x', locality: `Ward ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 11.5 + place * 0.3, longitude: 76.2 } }
const report = (owner, location, { details = 'Ground floor flooded.', trapped = null, summary = 'Water entering homes near the old mill' } = {}) =>
  t.createReport(owner, { summary, details, location, assistanceNeeds: ['rescue'], reportedImpacts: { peopleTrapped: trapped } })
const calc = async (id, fn = 'medha_calculate_priority') => (await t.query(`select public.${fn}($1) as a`, [id]))[0].a
const factor = (a, key) => a.factors.find((f) => f.key === key)
const newIncident = async (id) => (await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id]))[0].r.incidentId
async function link(id) {
  const plan = (await t.query('select public.niriksha_match_report($1) as m', [id]))[0].m
  const r = (await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, $2, $3) as r`, [id, plan.decision, plan.incidentId]))[0].r
  assert.equal(r.ok, true, JSON.stringify(r))
  return plan.decision
}

before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen' })
  for (let i = 0; i < 4; i++) reporters.push(await t.createUser({ role: 'victim', displayName: `Reporter ${i}` }))
})
after(async () => t?.db.close())

test('hazards stated in the report text become quoted, explained factors', async () => {
  const plain = await report(citizen, spot())
  const hazards = await report(citizen, spot(), { details: 'The bridge has collapsed, the water is chest-deep and there are live wires in the water. A wall collapsed next door.' })
  const a = await calc(plain)
  const b = await calc(hazards)
  assert.equal(a.algorithmVersion, 'medha-rules-v5')
  for (const key of ['access-cut-off', 'structural-damage', 'electrical-hazard', 'dangerous-water']) assert.ok(factor(b, key), key)
  assert.match(factor(b, 'access-cut-off').explanation, /"bridge has collapsed"/)
  assert.match(factor(b, 'dangerous-water').explanation, /"chest-deep"/)
  assert.equal(b.score, a.score + 2 + 3 + 2 + 2)
  assert.ok(!a.factors.some((f) => f.source === 'report_text'), 'no text factor without the words')
})

test('people at risk across linked reports: the highest count, never a sum, disagreement shown', async () => {
  const at = spot()
  const a = await report(reporters[0], at, { trapped: null })
  const inc = await newIncident(a)
  const b = await report(reporters[1], at, { trapped: 6 })
  assert.equal(await link(b), 'link')
  let x = await calc(a)
  const linked = factor(x, 'linked-people-trapped')
  assert.ok(linked, 'risk from the linked report counted for the report that gave none')
  assert.equal(linked.points, 5)
  assert.match(linked.label, /Up to 6 people trapped reported in linked reports/)
  assert.match(linked.explanation, new RegExp(`${a}: not stated, ${b}: 6`))
  assert.doesNotMatch(linked.explanation, /disagree/)

  const c = await report(reporters[2], at, { trapped: 2 })
  assert.equal(await link(c), 'link')
  x = await calc(a)
  assert.match(factor(x, 'linked-people-trapped').label, /Up to 6/, 'the highest, not 6 + 2')
  assert.match(factor(x, 'linked-people-trapped').explanation, /the reports disagree, so this needs checking/)
  assert.equal(factor(await calc(b), 'linked-people-trapped'), undefined, 'a report that states its own count is not double-counted')
  assert.ok(inc)
})

test('NIRIKSHA conflicts lower confidence and require review; the reported risk is not lowered', async () => {
  const at = spot()
  const a = await report(reporters[0], at, { trapped: 4 })
  await newIncident(a)
  const before = await calc(a)
  assert.equal(before.reviewRequired, false)

  const b = await report(reporters[1], at, { trapped: 12 })
  assert.equal(await link(b), 'link', 'a count disagreement still links')
  const soft = await calc(a)
  assert.ok(factor(soft, 'niriksha-conflicts'))
  assert.equal(Math.round((before.confidence - soft.confidence) * 100), 5, 'one disagreement: -5 confidence')
  assert.equal(soft.score, before.score, 'reported risk unchanged')

  const c = await report(reporters[2], at, { trapped: 0, details: 'Nobody is trapped, all evacuated.' })
  assert.equal(await link(c), 'review', 'the contradiction is held for review')
  const hard = await calc(a)
  assert.equal(hard.reviewRequired, true)
  assert.ok(hard.reviewReasons.includes('A contradicting report is waiting for a match review'))
  assert.match(factor(hard, 'niriksha-conflicts').label, /a contradicting report waits for review/)
  assert.ok(hard.confidence < soft.confidence)

  await t.query(`select public.medha_assess_core($1)`, [a])
  const [stored] = await t.query(`select algorithm_version, factors from public.medha_incident_analysis where report_id = $1`, [a])
  assert.equal(stored.algorithm_version, 'medha-rules-v5')
  assert.equal(stored.factors.reviewRequired, true, 'the review requirement is stored with the assessment')
})

test('staff compare the v2 and v3 rules on open reports; citizens cannot', async () => {
  const id = await report(citizen, spot(), { details: 'Road is cut off by the river.' })
  const { data, error } = await t.rpc(helper, 'ops_tatpar_rules_comparison', { p_dataset_mode: 'live_demo', p_limit: 100 })
  assert.equal(error, null)
  const row = data.find((r) => r.reportId === id)
  assert.ok(row)
  assert.equal(row.changed, true)
  // "v3" is the current rules (medha-rules-v5): +2 for the access phrase, and -2 because high urgency
  // gives 3 points instead of 5.
  assert.equal(row.v3.score, row.v2.score + 2 - 2)
  assert.deepEqual(row.newFactors, ['Access reported cut off'])
  assert.ok((await t.rpc(citizen, 'ops_tatpar_rules_comparison', { p_dataset_mode: 'live_demo', p_limit: 10 })).error)
})

test('a report linking into an incident triggers a reassessment of the primary only when it would change', async () => {
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  const at = spot()
  const primary = await report(reporters[0], at, { trapped: null })
  await newIncident(primary)
  await t.query(`select public.medha_assess_core($1)`, [primary])
  await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'ctx-worker', log: () => {} })
  const linked = await report(reporters[1], at, { trapped: 5 })
  assert.equal(await link(linked), 'link')
  await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'ctx-worker', log: () => {} })
  const props = await t.query(`select status, args, rationale from public.agent_actions where target_id = $1 and action_type = 'tatpar.assess_incident' and args ? 'linkedReportId'`, [primary])
  assert.equal(props.length, 1, 'one reassessment of the primary')
  assert.equal(props[0].status, 'awaiting_approval')
  assert.equal(props[0].args.linkedReportId, linked)
  assert.match(props[0].rationale, /was linked to .*would change from .* Evidence: \+ Up to 5 people trapped reported in linked reports \(\+5\)/)
})

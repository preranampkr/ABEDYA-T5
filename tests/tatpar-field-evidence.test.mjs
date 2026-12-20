// TATPAR field evidence (20261228000100): responder reports become named, explained
// priority factors; TATPAR proposes a reassessment only when it would change the stored
// assessment, and explains the change.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let citizen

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
const runWorker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'field-worker', log: () => {} })
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const calc = async (id) => (await t.query('select public.medha_calculate_priority($1) as a', [id]))[0].a
const keys = (a) => a.factors.map((f) => f.key)
const stored = async (id) => (await t.query('select suggested_priority, score, confidence, algorithm_version, factors from public.medha_incident_analysis where report_id = $1', [id]))[0]
const fieldProposals = async (id) => t.query(
  `select id, status, rationale, args from public.agent_actions where target_id = $1 and action_type = 'tatpar.assess_incident' and args ? 'fieldStatus' order by created_at`, [id])

let place = 0
/** A report in its own incident, verified, dispatched and claimed by the helper. */
async function dispatched(overrides = {}) {
  place += 1
  const id = await t.createReport(citizen, {
    summary: `Water rising at house ${place}`, urgency: 'medium', assistanceNeeds: ['shelter'],
    location: { label: 'Test', locality: `Field ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 12.0 + place * 0.3, longitude: 76.0 },
    ...overrides,
  })
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
  assert.equal(r.ok, true, JSON.stringify(r))
  await t.moveReportToReview(admin, id)
  await t.verifyReport(admin, id)
  await t.query(`select public.medha_assess_core($1)`, [id])
  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: `field-dispatch-${id}`, p_incident_id: id, p_unit_id: unit, p_priority: 'medium', p_mission_brief: 'Check the house', p_dataset_mode: 'live_demo' })
  assert.equal(d.ok, true, JSON.stringify(d))
  const c = await ok(helper, 'companion_claim_incident', { p_idempotency_key: `field-claim-${id}`, p_report_id: id, p_dataset_mode: 'live_demo' })
  assert.equal(c.ok, true, JSON.stringify(c))
  return { id, orderId: d.order.id }
}
let k = 0
async function field(x, status, note = null, extra = {}) {
  const result = await ok(helper, 'ops_field_update', {
    p_idempotency_key: `field-update-key-${++k}`, p_incident_id: x.id, p_expected_order_id: x.orderId, p_status: status, p_note: note,
    p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...extra,
  })
  assert.equal(result.ok, true, `field update ${status}: ${JSON.stringify(result)}`)
  return result
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Field Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen With Account' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('field status becomes explained factors; without field evidence nothing changes', async () => {
  const x = await dispatched()
  const base = await calc(x.id)
  assert.equal(base.algorithmVersion, 'medha-rules-v3')
  assert.ok(!keys(base).some((key) => key.startsWith('field-')), 'no field factor before any field report')

  await field(x, 'en_route')
  assert.equal((await calc(x.id)).score, base.score, 'on the way is not evidence about the people')

  await field(x, 'blocked', 'Bridge washed away, taking the hill road')
  const blocked = await calc(x.id)
  const factor = blocked.factors.find((f) => f.key === 'field-blocked')
  assert.ok(factor, 'blocked factor present')
  assert.equal(factor.points, 3)
  assert.match(factor.label, /Bridge washed away/)
  assert.match(factor.explanation, /Responder Kiran/)
  assert.equal(blocked.score, base.score + 3)

  await field(x, 'on_scene', 'Two elderly people on the first floor')
  const onScene = await calc(x.id)
  assert.ok(!keys(onScene).includes('field-blocked'), 'only the latest status counts')
  assert.ok(keys(onScene).includes('field-on-scene'))
  assert.equal(onScene.score, base.score)
  assert.equal(Math.round(onScene.confidence * 100), Math.min(100, Math.round(base.confidence * 100) + 10))

  await field(x, 'rescued', 'All safe', { p_rescued_count: 2 })
  assert.ok(!keys(await calc(x.id)).some((key) => key.startsWith('field-')), 'a resolved dispatch is history')
})

test('TATPAR proposes only a reassessment that changes something, and explains it', async () => {
  const x = await dispatched()
  await runWorker()
  const before = await stored(x.id)

  await field(x, 'en_route', 'Leaving the base now')
  await runWorker()
  assert.equal((await fieldProposals(x.id)).length, 0, 'a note that changes nothing creates no proposal')

  await field(x, 'blocked', 'Road under water near the school')
  await runWorker()
  const [proposal] = await fieldProposals(x.id)
  assert.ok(proposal, 'blocked: a proposal')
  assert.equal(proposal.status, 'awaiting_approval')
  assert.match(proposal.rationale, new RegExp(`from ${before.suggested_priority} \\(score ${before.score}`))
  assert.match(proposal.rationale, /Evidence: \+ Response team blocked: Road under water near the school \(\+3\)/)
  assert.equal(proposal.args.after.score, before.score + 3)

  const decided = await ok(admin, 'ops_decide_action', {
    p_idempotency_key: 'field-approve', p_action_id: proposal.id, p_decision: 'approve',
    p_reason: 'The team cannot reach them', p_dataset_mode: 'live_demo', p_args_patch: null,
  })
  assert.equal(decided.ok ?? true, true, JSON.stringify(decided))
  const afterApproval = await stored(x.id)
  assert.equal(afterApproval.score, before.score + 3)
  assert.equal(afterApproval.algorithm_version, 'medha-rules-v3')
  assert.ok(afterApproval.factors.factors.some((f) => f.key === 'field-blocked'))

  // The same evidence again changes nothing, so no second proposal.
  await field(x, 'blocked', 'Still blocked, trying another route')
  await runWorker()
  assert.equal((await fieldProposals(x.id)).length, 1, 'repeated evidence does not create a meaningless reassessment')
})

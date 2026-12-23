// The staging case of 2026-12-20 (SNK-0059/SNK-0060): under the supervised cap, report A's grouping
// waits for approval; report B arrives at the same place and is approved first; approving A then
// finds the plan stale. A must be re-planned by NIRIKSHA, never left without an incident or proposal.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let citizen
before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  citizen = await t.createUser({ displayName: 'Citizen' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'replan-worker', log: () => {} })
const place = { label: 'Mandya road', locality: 'Mandya', taluk: 'Udupi', district: 'Udupi', latitude: 13.36, longitude: 74.76 }
const submit = async (key, summary) => (await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: key, p_simulation_run_id: null, p_report: {
  reportType: 'sos', category: 'blocked_road', urgency: 'high', assistanceNeeds: ['evacuation'], summary, details: summary,
  location: place, reporter: { name: 'R', phone: '+919800000077', contactPreference: 'phone' } } })).data
const proposal = async (report) => (await t.query(`select id, status, args from public.agent_actions where action_type = 'niriksha.consolidate_report' and target_id = $1 order by created_at`, [report]))
const approve = async (actionId, key) => (await t.rpc(admin, 'ops_decide_action', { p_idempotency_key: key, p_action_id: actionId, p_decision: 'approve',
  p_reason: 'Checked on the map', p_dataset_mode: 'live_demo', p_args_patch: null })).data

test('an approved grouping that went stale is re-planned, not left without an incident', async () => {
  const a = await submit('replan-report-a-0001', 'Roads are blocked. No evacuation route')
  await worker()
  const [planA] = await proposal(a.reportId)
  assert.equal(planA.status, 'awaiting_approval')
  assert.equal(planA.args.decision, 'new')

  const b = await submit('replan-report-b-0001', 'No way to get out, road under water')
  await worker()
  const [planB] = await proposal(b.reportId)
  assert.equal(planB.args.decision, 'new', 'A is not an incident yet, so B cannot be matched to it')
  assert.equal((await approve(planB.id, 'replan-approve-b-001')).ok, true)

  const decided = await approve(planA.id, 'replan-approve-a-001')
  assert.equal(decided.replanned, true, JSON.stringify(decided))
  assert.match(decided.message, /NIRIKSHA is re-checking/)
  assert.equal((await proposal(a.reportId))[0].status, 'failed', 'the stale plan is still refused')

  await worker()
  const plans = await proposal(a.reportId)
  assert.equal(plans.length, 2, 'NIRIKSHA made a new proposal for A')
  const replan = plans[1]
  assert.ok(['review', 'link'].includes(replan.args.decision), `re-planned against B's incident: ${replan.args.decision}`)
  assert.ok(['awaiting_approval', 'escalated'].includes(replan.status), 'a person still decides')

  // Approving the same stale decision again replays; it never queues a second re-plan.
  const again = await approve(planA.id, 'replan-approve-a-001')
  assert.equal(again.replanned, true)
  await worker()
  assert.equal((await proposal(a.reportId)).length, 2)
})

test('a rejected or successful decision never triggers a re-plan', async () => {
  const c = await submit('replan-report-c-0001', 'Tree fallen across the highway near the toll')
  await t.query(`update public.sanket_reports set latitude = 13.6, longitude = 74.9 where id = $1`, [c.reportId])
  await worker()
  const [planC] = await proposal(c.reportId)
  const r = await approve(planC.id, 'replan-approve-c-001')
  assert.equal(r.ok, true)
  assert.equal(r.replanned, undefined)
  const events = await t.query(`select count(*)::int n from public.agent_events where idempotency_key like 'incident.reported:replan:%' and aggregate_id = $1`, [c.reportId])
  assert.equal(events[0].n, 0)
})

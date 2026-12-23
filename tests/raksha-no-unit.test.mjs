// RAKSHA "no suitable unit" (20270102000200): when no available unit can serve, RAKSHA escalates
// with every unit considered and why, never files a dispatch proposal without a unit, and the
// citizen is told no team is assigned yet. Distances are labelled straight-line.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { explainUnits, nextSteps, requiredCapabilities } from '../worker/agents/raksha.ts'

let t
let admin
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
const worker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'no-unit-worker', log: () => {} })
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
let n = 0
async function fixtureReport(summary) {
  n += 1
  const id = await t.createReport(citizen, { summary: `[STG] ${summary} ${n}`, category: 'flooding', assistanceNeeds: ['rescue'],
    location: { label: 'x', locality: `Test ward ${n}`, taluk: 'Udupi', district: 'Udupi', latitude: 11 + n * 0.4, longitude: 77 } })
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
  assert.equal(r.ok, true, JSON.stringify(r))
  return id
}
async function testUnit(id, capabilities, status = 'available') {
  await t.createUnit({ id, name: `[STG] ${id}` })
  await t.query(`update public.sena_response_units set capabilities = $2, status = $3, current_location = jsonb_build_object('latitude', 11.4, 'longitude', 77.0) where id = $1`, [id, `{${capabilities.join(',')}}`, status])
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer Meera' })
  citizen = await t.createUser({ role: 'victim', displayName: '[STG] Citizen' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('the reasons and next steps come from the units themselves', () => {
  const required = ['water_rescue']
  const considered = explainUnits([
    { id: 'U1', name: 'Boat A', capabilities: ['water_rescue'], personnelCount: 6, distanceKm: 2, status: 'deployed', assignedIncidentId: 'SNK-9' },
    { id: 'U2', name: 'Boat B', capabilities: ['water_rescue'], personnelCount: 6, distanceKm: 5, status: 'rest', assignedIncidentId: null },
    { id: 'U3', name: 'Ambulance', capabilities: ['medical'], personnelCount: 3, distanceKm: 1, status: 'available', assignedIncidentId: null },
  ], required)
  assert.deepEqual(considered.map((u) => [u.id, u.reasons]), [
    ['U1', ['deployed on SNK-9']],
    ['U2', ['resting or under maintenance']],
    ['U3', ['has none of the required capabilities (water_rescue)']],
  ])
  const steps = nextSteps(considered, required)
  assert.match(steps[0], /^Free Boat A: resolve or cancel its dispatch \(deployed on SNK-9\)/)
  assert.match(steps[1], /^Bring Boat B back from rest/)
  assert.ok(steps.some((s) => /Request a unit with water_rescue/.test(s)))
})

test('no suitable unit: an escalation with reasons, no empty dispatch proposal, the citizen told honestly', async () => {
  const required = requiredCapabilities('flooding', ['rescue'])
  assert.ok(required.length > 0)
  // The test-dataset pool: one capable boat busy elsewhere, one capable boat resting, one unit without the capability.
  const busyReport = await fixtureReport('Other emergency')
  await t.moveReportToReview(admin, busyReport)
  await t.verifyReport(admin, busyReport)
  await testUnit('UNIT-STGTEST-busy', required)
  const busy = await ok(admin, 'ops_dispatch', { p_idempotency_key: 'no-unit-busy-dispatch', p_incident_id: busyReport, p_unit_id: 'UNIT-STGTEST-busy', p_priority: 'high', p_mission_brief: 'Elsewhere', p_dataset_mode: 'qa' })
  assert.equal(busy.ok, true, JSON.stringify(busy))
  await testUnit('UNIT-STGTEST-rest', required, 'rest')
  await testUnit('UNIT-STGTEST-medic', ['medical'])
  await worker()
  await t.query(`update public.agent_actions set status = 'rejected' where status in ('awaiting_approval', 'escalated')`)

  const report = await fixtureReport('Family trapped by water')
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()

  const actions = await t.query(`select id, action_type, status, args, rationale from public.agent_actions where target_id = $1 and agent = 'RAKSHA'`, [report])
  assert.ok(!actions.some((a) => a.action_type === 'raksha.dispatch_unit'), 'no dispatch proposal without a unit')
  const [esc] = actions.filter((a) => a.action_type === 'raksha.no_suitable_unit')
  assert.ok(esc, 'no-suitable-unit escalation recorded')
  assert.equal(esc.status, 'escalated', 'a person must look')
  const byId = Object.fromEntries(esc.args.considered.map((u) => [u.id, u.reasons.join('; ')]))
  assert.equal(byId['UNIT-STGTEST-busy'], `deployed on ${busyReport}`)
  assert.equal(byId['UNIT-STGTEST-rest'], 'resting or under maintenance')
  assert.match(byId['UNIT-STGTEST-medic'], /has none of the required capabilities/)
  assert.ok(!esc.args.considered.some((u) => !u.id.startsWith('UNIT-STGTEST-')), 'only units of the incident\'s own dataset are considered')
  assert.equal(esc.args.distanceBasis, 'straight_line')
  assert.match(esc.rationale, /No available unit can serve .*Next: Free \[STG\] UNIT-STGTEST-busy: resolve or cancel its dispatch/)

  const inbox = await ok(citizen, 'companion_my_notifications', { p_limit: 50 })
  const notice = inbox.items.find((i) => i.reportId === report && i.title === 'No team assigned yet')
  assert.ok(notice, 'citizen told no team is assigned yet')
  assert.match(notice.body, /No rescue team is free for your report/)
  assert.ok(!inbox.items.some((i) => i.reportId === report && i.kind === 'team_assigned'), 'never told a team was assigned')

  // Acknowledging changes nothing; the person then acts with the existing tools.
  const decided = await ok(admin, 'ops_decide_action', { p_idempotency_key: 'no-unit-ack', p_action_id: esc.id, p_decision: 'approve', p_reason: 'Calling the district control room', p_dataset_mode: 'qa', p_args_patch: null })
  assert.equal(decided.ok ?? true, true, JSON.stringify(decided))
  assert.equal((await t.query('select status from public.agent_actions where id = $1', [esc.id]))[0].status, 'executed')
  assert.equal((await t.query('select count(*)::int n from public.sena_dispatch_orders where incident_id = $1', [report]))[0].n, 0, 'nothing dispatched')

  // Freeing the busy boat lets the incident be dispatched by a person.
  const cancelled = await ok(admin, 'ops_cancel_dispatch', { p_idempotency_key: 'no-unit-free-boat', p_incident_id: busyReport, p_expected_order_id: busy.order.id, p_reason: 'Needed for the trapped family', p_dataset_mode: 'qa' })
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: 'no-unit-dispatch-now', p_incident_id: report, p_unit_id: 'UNIT-STGTEST-busy', p_priority: 'critical', p_mission_brief: 'Boat rescue', p_dataset_mode: 'qa' })
  assert.equal(d.ok, true, JSON.stringify(d))
})

test('a partly suitable unit is still proposed, with what it lacks and a straight-line distance', async () => {
  const report = await fixtureReport('Water and an injured person')
  await t.query(`update public.sanket_reports set assistance_needs = '{rescue,medical}' where id = $1`, [report])
  await testUnit('UNIT-STGTEST-boat2', ['water_rescue'])
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()
  const [p] = await t.query(`select args, rationale from public.agent_actions where target_id = $1 and action_type = 'raksha.dispatch_unit'`, [report])
  assert.ok(p, 'dispatch proposed')
  assert.equal(p.args.unitId, 'UNIT-STGTEST-boat2')
  assert.equal(p.args.distanceBasis, 'straight_line')
  assert.ok(p.args.missingCapabilities.length > 0, 'what the unit lacks is recorded')
  assert.match(p.rationale, /\(missing .*\)/)
  assert.match(p.rationale, /km away in a straight line|distance unknown/)
})

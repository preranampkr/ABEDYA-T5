// Unit dataset isolation (20261226000100): a live incident is only ever served by a live
// unit, a staging test incident by a test unit, a simulated incident by a unit of the
// same simulation run. Checked on RAKSHA's search, every dispatch path and reassignment.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let citizen
let runA
let runB
const U = {}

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
const runWorker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'scope-worker', log: () => {} })

let place = 0
/** A verified report in its own incident; label '[STG] …' makes it a staging test record. */
async function incident({ label = '', run = null } = {}) {
  place += 1
  const location = { label: 'Test place', locality: `Place ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 12.5 + place * 0.2, longitude: 75.5 }
  const id = await t.createReport(citizen, { summary: `${label}Flooded street number ${place}`, location })
  if (run) await t.query('update public.sanket_reports set simulation_run_id = $2 where id = $1', [id, run])
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
  assert.equal(r.ok, true, JSON.stringify(r))
  await t.moveReportToReview(helper, id)
  await t.verifyReport(helper, id)
  return id
}
async function unit(id, { name, run = null } = {}) {
  await t.createUnit({ id, name })
  if (run) await t.query('update public.sena_response_units set simulation_run_id = $2 where id = $1', [id, run])
  return id
}
const commit = (reportId, unitId) => t.rpc(helper, 'sena_commit_assignment', {
  p_incident_id: reportId, p_unit_id: unitId, p_priority: 'critical', p_mission_brief: 'Boats to the flooded street',
})
const candidates = async (reportId) => {
  const [{ c }] = await t.query('select public.agent_candidate_units($1) as c', [reportId])
  return c.map((u) => u.id)
}
const orderCount = async (reportId) => (await t.query('select count(*)::int n from public.sena_dispatch_orders where incident_id = $1', [reportId]))[0].n
const unitState = async (id) => (await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [id]))[0]

function assertScopeRefusal(result, label) {
  assert.ok(result.error, `${label}: refused`)
  assert.equal(result.error.code, 'AB409', `${label}: ${result.error.message}`)
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Scope Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen With Account' })
  ;[{ id: runA }] = await t.query(`insert into public.simulation_runs (scenario) values ('Run A (simulated)') returning id`)
  ;[{ id: runB }] = await t.query(`insert into public.simulation_runs (scenario) values ('Run B (simulated)') returning id`)
  // Ids sort so that, without the fix, the wrong unit would come first in RAKSHA's list.
  U.live = await unit('UNIT-A-LIVE-1')
  U.live2 = await unit('UNIT-A-LIVE-2')
  U.test = await unit('UNIT-STGTEST-scope-1', { name: '[STG] Test boat' })
  U.test2 = await unit('UNIT-STGTEST-scope-2', { name: '[STG] Test boat 2' })
  U.simA = await unit('UNIT-SIM-A-1', { run: runA })
  U.simB = await unit('UNIT-SIM-B-1', { run: runB })
})

after(async () => t?.db.close())

test("RAKSHA's search only returns units of the incident's own dataset", async () => {
  const live = await incident()
  const fixture = await incident({ label: '[STG] ' })
  const simA = await incident({ run: runA })
  const forLive = await candidates(live)
  assert.ok(forLive.includes(U.live) && forLive.includes(U.live2), 'live units are offered')
  assert.ok(!forLive.some((id) => id.startsWith('UNIT-STGTEST-') || id.startsWith('UNIT-SIM-')), `live: no test or simulated unit (${forLive})`)
  const forFixture = await candidates(fixture)
  assert.ok(forFixture.length > 0 && forFixture.every((id) => id.startsWith('UNIT-STGTEST-')), `test: test units only (${forFixture})`)
  assert.deepEqual(await candidates(simA), [U.simA], 'simulation: units of the same run only')
})

test('a dispatch across datasets is refused in both directions; the unit stays free', async () => {
  const live = await incident()
  const fixture = await incident({ label: '[STG] ' })
  const simA = await incident({ run: runA })

  assertScopeRefusal(await commit(live, U.test), 'live incident, test unit')
  assertScopeRefusal(await commit(fixture, U.live), 'test incident, live unit')
  assert.equal((await commit(live, U.simA)).data?.code, 'simulation_mismatch', 'live incident, simulated unit (existing check)')
  const crossRun = await commit(simA, U.simB)
  assert.ok(crossRun.error || crossRun.data?.ok === false, 'simulation run A incident, run B unit')
  for (const [report] of [[live], [fixture], [simA]]) assert.equal(await orderCount(report), 0)
  assert.deepEqual(await unitState(U.live), { status: 'available', assigned_incident_id: null })
  assert.deepEqual(await unitState(U.test), { status: 'available', assigned_incident_id: null })

  // The Command Centre path (ops_dispatch) in QA mode, which shows both datasets.
  const viaOps = await t.rpc(admin, 'ops_dispatch', {
    p_idempotency_key: 'scope-ops-1', p_incident_id: fixture, p_unit_id: U.live, p_priority: 'high',
    p_mission_brief: 'Boats', p_dataset_mode: 'qa',
  })
  assertScopeRefusal(viaOps, 'ops_dispatch in QA mode, test incident, live unit')
  assert.equal((await t.query(`select count(*)::int n from public.ops_mutation_receipts where idempotency_key = 'scope-ops-1'`))[0].n, 0,
    'nothing is stored, so a corrected request can be sent')

  // Same dataset still works.
  const ok = await commit(fixture, U.test)
  assert.equal(ok.error, null)
  assert.equal(ok.data.ok, true, JSON.stringify(ok.data))
})

test('reassignment cannot move an order to a unit of another dataset', async () => {
  const live = await incident()
  const first = await commit(live, U.live2)
  assert.equal(first.data?.ok, true, JSON.stringify(first.data ?? first.error))
  const reassign = (unitId) => t.rpc(helper, 'sena_reassign_unit', {
    p_incident_id: live, p_expected_order_id: first.data.order.id, p_new_unit_id: unitId, p_reason: 'Boat engine failure on the original unit',
  })
  const toTest = await reassign(U.test2)
  assert.ok(toTest.error?.code === 'AB409', `to a test unit: ${JSON.stringify(toTest.error ?? toTest.data)}`)
  const toSim = await reassign(U.simB)
  assert.ok(toSim.error?.code === 'AB409', `to a simulated unit: ${JSON.stringify(toSim.error ?? toSim.data)}`)
  const [order] = await t.query('select status, unit_id from public.sena_dispatch_orders where id = $1', [first.data.order.id])
  assert.deepEqual([order.status, order.unit_id], ['dispatched', U.live2], 'the order is unchanged')
  assert.deepEqual(await unitState(U.test2), { status: 'available', assigned_incident_id: null })
})

test('RAKSHA proposes same-dataset units; approving a cross-dataset unit fails and dispatches nothing', async () => {
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  // Free every unit from the earlier tests' orders' point of view: use fresh units.
  const liveUnit = await unit('UNIT-B-LIVE-9')
  const testUnit = await unit('UNIT-STGTEST-scope-9', { name: '[STG] Test boat 9' })
  const live = await incident()
  const fixture = await incident({ label: '[STG] ' })
  await runWorker()

  const proposal = async (reportId) => (await t.query(
    `select id, status, args from public.agent_actions where target_id = $1 and action_type = 'raksha.dispatch_unit' order by created_at desc limit 1`, [reportId]))[0]
  const forLive = await proposal(live)
  const forFixture = await proposal(fixture)
  assert.ok(forLive && forFixture, 'RAKSHA proposed a dispatch for both')
  assert.ok(!String(forLive.args.unitId).startsWith('UNIT-STGTEST-') && !String(forLive.args.unitId).startsWith('UNIT-SIM-'),
    `live incident got live unit ${forLive.args.unitId}`)
  assert.ok(String(forFixture.args.unitId).startsWith('UNIT-STGTEST-'), `test incident got test unit ${forFixture.args.unitId}`)

  // A person changes the unit to a live one while approving: the dispatch is refused at commit.
  const decided = await t.rpc(admin, 'ops_decide_action', {
    p_idempotency_key: 'scope-decide-1', p_action_id: forFixture.id, p_decision: 'approve',
    p_reason: 'Approving with a different unit', p_dataset_mode: 'qa', p_args_patch: { unitId: liveUnit },
  })
  const [after] = await t.query('select status, error from public.agent_actions where id = $1', [forFixture.id])
  assert.notEqual(after.status, 'executed', `not executed (decision: ${JSON.stringify(decided.data ?? decided.error)})`)
  assert.equal(await orderCount(fixture), 0, 'no order was created')
  assert.deepEqual(await unitState(liveUnit), { status: 'available', assigned_incident_id: null })
  assert.ok(testUnit)
})

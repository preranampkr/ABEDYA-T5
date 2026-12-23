// Operations contracts: dataset isolation, the deterministic Udupi replay, the
// unit accounting invariant, worker liveness and idempotent decisions/dispatch.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { seedUdupiFloodReplay, UDUPI_REPLAY_REPORTS } from '../worker/scenarios.ts'

let t
let admin
let helper
let victim
let replay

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
const log = []
const runtime = () => ({ db: agentDb(), composer: templateComposer, worker: 'contracts-worker', log: (line) => log.push(line) })
const summary = async (mode, runId = null) => {
  const { data, error } = await t.rpc(helper, 'ops_situation_summary', { p_mode: mode, p_replay_run_id: runId })
  assert.equal(error, null, error?.message)
  return data
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Contracts Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Contracts Helper' })
  victim = await t.createUser({ role: 'victim', displayName: 'Contracts Citizen' })

  // One live report, and staging validation fixtures shaped like scripts/validate-staging-sena.mjs.
  await t.createReport(victim, { summary: 'Water rising around our house in Kundapura' })
  await t.createReport(victim, { summary: '[STAGING TEST] SENA validation A run-1' })
  await t.createUnit({ id: 'UNIT-LIVE-0001', name: 'Live Unit' })
  await t.createUnit({ id: 'UNIT-STGTEST-0001', name: '[STAGING TEST] Unit 1' })

  replay = await seedUdupiFloodReplay(agentDb(), admin)
  const totals = await runUntilIdle(runtime())
  assert.equal(totals.failed, 0, log.join('\n'))
})

after(async () => t?.db.close())

test('the replay seed is deterministic and stays in its own simulation run', async () => {
  assert.equal(UDUPI_REPLAY_REPORTS.length, 11)
  assert.deepEqual(Object.keys(replay.reportsByKey), UDUPI_REPLAY_REPORTS.map((r) => r.key))
  const rows = await t.query('select id, simulation_run_id from public.sanket_reports where id = any($1)', [replay.incidents])
  assert.equal(rows.length, 11)
  assert.ok(rows.every((r) => r.simulation_run_id === replay.runId))
})

test('near-duplicates are consolidated and the low-confidence report is held for a person', async () => {
  const incidentOf = async (key) => (await t.query(
    `select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null`,
    [replay.reportsByKey[key]]))[0]?.incident_id
  assert.equal(await incidentOf('BRB-1'), await incidentOf('BRB-2'), 'Brahmavar bridge reports share an incident')
  assert.equal(await incidentOf('MLP-1'), await incidentOf('MLP-2'), 'Malpe reports share an incident')
  assert.notEqual(await incidentOf('BRB-3'), await incidentOf('BRB-1'), 'the vague report is not linked automatically')
  const held = await t.query(
    `select decision, band from public.niriksha_match_candidates where report_id = $1`, [replay.reportsByKey['BRB-3']])
  assert.ok(held.some((c) => c.decision === 'pending' && c.band === 'review'), `BRB-3 should wait for a person: ${JSON.stringify(held)}`)
})

test('live_demo counts only live records; QA and replay are explicit', async () => {
  const live = await summary('live_demo')
  const qa = await summary('qa')
  const rep = await summary('replay', replay.runId)

  // Earlier migrations seed some live units; the fixture and replay units must not be among them.
  const liveUnits = await t.query(`select id from public.sena_response_units
    where public.ops_dataset_of(simulation_run_id, id, name) = 'live'`)
  assert.equal(live.units.total, liveUnits.length)
  assert.ok(!liveUnits.some((u) => u.id === 'UNIT-STGTEST-0001'))
  assert.equal(live.excluded.testFixtures, 1, 'the staging fixture incident is excluded and counted as excluded')
  assert.ok(live.excluded.simulation >= 9, 'replay incidents are excluded')
  assert.equal(live.incidents.open, 1)

  assert.equal(rep.units.total, 6, 'the six replay units')
  assert.equal(rep.excluded.live, 1)
  assert.equal(rep.excluded.testFixtures, 1)
  assert.ok(rep.incidents.open >= 9 && rep.incidents.open <= 10, `replay incidents: ${rep.incidents.open}`)

  assert.equal(qa.units.total, live.units.total + rep.units.total + 1)
  assert.equal(qa.incidents.open, live.incidents.open + rep.incidents.open + 1)

  const { error } = await t.rpc(helper, 'ops_situation_summary', { p_mode: 'everything', p_replay_run_id: null })
  assert.match(error?.message ?? '', /dataset mode/)
})

test('the unit accounting invariant holds in every mode', async () => {
  for (const mode of ['live_demo', 'qa', 'replay']) {
    const s = await summary(mode, mode === 'replay' ? replay.runId : null)
    assert.equal(s.units.total, s.units.available + s.units.deployed + s.units.maintenance, mode)
    assert.ok(s.activeOrders <= s.units.deployed, mode)
    assert.equal(s.invariant.ok, true, `${mode}: ${JSON.stringify(s.invariant)}`)
  }
})

test('a unit holding an active order while not deployed breaks the invariant visibly', async () => {
  const order = (await t.query(`select unit_id from public.sena_dispatch_orders o
    join public.sena_response_units u on u.id = o.unit_id
    where o.status not in ('resolved', 'reassigned') and u.simulation_run_id = $1 limit 1`, [replay.runId]))[0]
  assert.ok(order, 'the replay produced at least one dispatch')
  await t.query('begin')
  try {
    await t.query(`update public.sena_response_units set status = 'available' where id = $1`, [order.unit_id])
    const s = await summary('replay', replay.runId)
    assert.equal(s.invariant.ok, false)
    assert.deepEqual(s.invariant.unitsWithOrderNotDeployed, [order.unit_id])
  } finally {
    await t.query('rollback')
  }
})

test('only active responders can read the operations summary', async () => {
  const { error } = await t.rpc(victim, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })
  assert.match(error?.message ?? '', /responder access/)
})

test('the client and the database classify datasets identically', async () => {
  const { datasetOf } = await import('../src/features/ops/model.ts')
  const samples = [
    [null, 'SNK-0001', 'Water rising'], [null, 'SNK-0002', '[STAGING TEST] SENA validation A'],
    [null, 'UNIT-STGTEST-0003', 'Unit'], [null, 'UNIT-0001', '[STG] helper'], [null, 'UNIT-0002', 'Team [STAGING TEST]'],
    ['00000000-0000-0000-0000-000000000001', 'UNIT-STGTEST-9', '[STAGING TEST] x'], [null, null, null],
  ]
  for (const [run, id, label] of samples) {
    const [{ d }] = await t.query('select public.ops_dataset_of($1::uuid, $2, $3) as d', [run, id, label])
    assert.equal(datasetOf(run, id, label), d, `${run} ${id} ${label}`)
  }
})

test('isolateSnapshot removes fixtures and everything that refers to them, except in QA', async () => {
  const { isolateSnapshot, EMPTY_SNAPSHOT } = await import('../src/features/ops/model.ts')
  const s = {
    ...EMPTY_SNAPSHOT,
    reports: [{ id: 'SNK-1', summary: 'Real flood' }, { id: 'SNK-2', summary: '[STAGING TEST] SENA validation' }],
    memberships: [{ id: 1, incident_id: 'INC-1', report_id: 'SNK-1' }, { id: 2, incident_id: 'INC-2', report_id: 'SNK-2' }],
    incidents: [{ id: 'INC-1', primary_membership_id: 1 }, { id: 'INC-2', primary_membership_id: 2 }],
    units: [{ id: 'UNIT-1', name: 'Real unit', simulation_run_id: null }, { id: 'UNIT-STGTEST-1', name: '[STAGING TEST] Unit 1', simulation_run_id: null }],
    orders: [{ id: 'ORD-1', incident_id: 'SNK-1', unit_id: 'UNIT-1' }, { id: 'ORD-2', incident_id: 'SNK-2', unit_id: 'UNIT-STGTEST-1' }],
    actions: [{ id: 'a1', target_id: 'SNK-1', args: { unitId: 'UNIT-1' } }, { id: 'a2', target_id: 'SNK-2', args: {} }, { id: 'a3', target_id: 'SNK-1', args: { unitId: 'UNIT-STGTEST-1' } }],
    events: [{ id: 10, aggregate_id: 'SNK-1' }, { id: 11, aggregate_id: 'INC-2' }],
    tasks: [{ id: 1, event_id: 10 }, { id: 2, event_id: 11 }],
    messages: [{ id: 'm1', report_id: 'SNK-1' }, { id: 'm2', report_id: 'SNK-2' }],
    field: {
      reports: [{ id: 1, incident_id: 'SNK-1', order_id: 'ORD-1', unit_id: 'UNIT-1', status: 'en_route' }, { id: 2, incident_id: 'SNK-2', order_id: 'ORD-2', unit_id: 'UNIT-STGTEST-1', status: 'blocked' }],
      supplies: [{ unitId: 'UNIT-1', items: { life_jackets: 4 }, version: 1 }, { unitId: 'UNIT-STGTEST-1', items: {}, version: 1 }],
    },
  }
  const live = isolateSnapshot(s, 'live_demo')
  assert.deepEqual(live.hidden, { reports: 1, units: 1 })
  assert.deepEqual(live.snapshot.incidents.map((i) => i.id), ['INC-1'])
  assert.deepEqual(live.snapshot.units.map((u) => u.id), ['UNIT-1'])
  assert.deepEqual(live.snapshot.orders.map((o) => o.id), ['ORD-1'])
  assert.deepEqual(live.snapshot.actions.map((a) => a.id), ['a1'])
  assert.deepEqual(live.snapshot.tasks.map((x) => x.id), [1])
  assert.deepEqual(live.snapshot.messages.map((m) => m.id), ['m1'])
  assert.deepEqual(live.snapshot.field.reports.map((f) => f.id), [1], 'fixture field reports never reach the live view')
  assert.deepEqual(live.snapshot.field.supplies.map((u) => u.unitId), ['UNIT-1'])
  assert.equal(isolateSnapshot(s, 'qa').snapshot, s)
})

// ---------------------------------------------------------------------------
// Step 2: liveness and idempotent mutations
// ---------------------------------------------------------------------------

const health = async () => {
  const { data, error } = await t.rpc(helper, 'ops_system_health', {})
  assert.equal(error, null, error?.message)
  return data
}
const beat = (secondsAgo, agents = ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH']) => t.query(
  `update public.agent_registry set last_heartbeat_at = now() - make_interval(secs => $1) where agent = any($2)`,
  [secondsAgo, agents])

test('fresh heartbeats report the configured mode; stale and dead ones never claim automatic', async () => {
  await beat(5)
  let h = await health()
  assert.equal(h.effectiveMode, h.configuredCap)
  assert.equal(h.automationLive, true)
  assert.ok(h.agents.every((a) => a.state === 'healthy'))

  await beat(150, ['SANDESH'])
  h = await health()
  assert.equal(h.effectiveMode, 'degraded')
  assert.equal(h.automationLive, false)
  assert.equal(h.agents.find((a) => a.agent === 'SANDESH').state, 'stale')
  assert.match(h.reason, /1 of 4 agents/)

  await beat(5 * 3600)
  h = await health()
  assert.equal(h.effectiveMode, 'manual')
  assert.equal(h.automationLive, false)
  assert.ok(h.agents.every((a) => a.state === 'dead'))
  assert.match(h.reason, /No worker heartbeat for 300 min/)
  assert.deepEqual(h.ttl, { healthySeconds: 90, deadSeconds: 300 })

  const { error } = await t.rpc(victim, 'ops_system_health', {})
  assert.match(error?.message ?? '', /responder access/)
})

async function verifiedLiveReport(summary) {
  const id = await t.createReport(victim, { summary })
  await t.verifyReport(helper, id)
  return id
}

test('dispatch with an idempotency key runs once; retries replay; conflicts are refused deterministically', async () => {
  const a = await verifiedLiveReport('Two people stuck in a car on a flooded road near Kota')
  const b = await verifiedLiveReport('Shop owner trapped by water inside the Barkur market')
  const u1 = await t.createUnit({ id: 'UNIT-LIVE-IDEM-1' })
  const u2 = await t.createUnit({ id: 'UNIT-LIVE-IDEM-2' })
  const dispatch = (key, incident, unit, brief = 'Boat rescue, two people') =>
    t.rpc(helper, 'ops_dispatch', { p_idempotency_key: key, p_incident_id: incident, p_unit_id: unit, p_priority: 'high', p_mission_brief: brief, p_dataset_mode: 'live_demo' })

  const first = (await dispatch('dispatch-key-0001', a, u1)).data
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.replayed, false)

  const retry = (await dispatch('dispatch-key-0001', a, u1)).data
  assert.equal(retry.replayed, true)
  assert.equal(retry.order.id, first.order.id, 'the retry returns the same order')
  const orders = await t.query(`select id from public.sena_dispatch_orders where incident_id = $1`, [a])
  assert.equal(orders.length, 1, 'no second order was created')

  assert.equal((await dispatch('dispatch-key-0001', a, u1, 'A different brief')).data.code, 'idempotency_key_reused')
  assert.equal((await dispatch('dispatch-key-0002', a, u2)).data.code, 'incident_already_dispatched')
  assert.equal((await dispatch('dispatch-key-0003', b, u1)).data.code, 'unit_unavailable')
  assert.equal((await dispatch('short', b, u2)).data.code, 'invalid_input')

  const s = await summary('live_demo')
  assert.equal(s.invariant.ok, true, JSON.stringify(s.invariant))
})

test('a live screen cannot dispatch a staging fixture or a simulated unit', async () => {
  const fixture = await verifiedLiveReport('[STAGING TEST] SENA validation dispatch')
  const live = await verifiedLiveReport('Family waiting on a terrace at Kundapura')
  const fixtureUnit = await t.createUnit({ id: 'UNIT-STGTEST-0099', name: '[STAGING TEST] Unit 99' })
  const liveUnit = await t.createUnit({ id: 'UNIT-LIVE-ISO-1' })
  const go = (key, incident, unit, mode) => t.rpc(helper, 'ops_dispatch', { p_idempotency_key: key, p_incident_id: incident, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Isolation check', p_dataset_mode: mode })

  assert.equal((await go('iso-key-0001', fixture, liveUnit, 'live_demo')).data.code, 'dataset_mismatch')
  assert.equal((await go('iso-key-0002', live, fixtureUnit, 'live_demo')).data.code, 'dataset_mismatch')
  assert.equal((await go('iso-key-0003', live, replay.unitsByKey['CD-MNP'], 'live_demo')).data.code, 'dataset_mismatch')
  assert.equal((await t.query(`select count(*)::int as n from public.sena_dispatch_orders where incident_id = any($1)`, [[fixture, live]]))[0].n, 0)
  // QA mode may act on fixtures: that is what it is for.
  assert.equal((await go('iso-key-0004', fixture, fixtureUnit, 'qa')).data.ok, true)
})

test('approving a decision is idempotent and a second approval is refused', async () => {
  const pending = (await t.query(`select a.id from public.agent_actions a
    where a.status in ('awaiting_approval', 'escalated') and a.simulation_run_id = $1
      and a.action_type = 'raksha.dispatch_unit' order by a.created_at limit 1`, [replay.runId]))[0]
  assert.ok(pending, 'the replay leaves at least one dispatch for a person')
  const decide = (key, decision = 'reject', mode = 'replay') => t.rpc(helper, 'ops_decide_action', {
    p_idempotency_key: key, p_action_id: pending.id, p_decision: decision, p_reason: 'Checked with the field team', p_dataset_mode: mode })

  assert.equal((await decide('decide-key-0001', 'reject', 'live_demo')).data.code, 'dataset_mismatch', 'a live screen cannot decide replay work')
  const first = (await decide('decide-key-0002')).data
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.status, 'rejected')
  assert.equal((await decide('decide-key-0002')).data.replayed, true)
  assert.equal((await decide('decide-key-0003', 'approve')).data.code, 'action_not_pending')
  const audit = await t.query(`select count(*)::int as n from public.audit_records where entity_id = $1 and action = 'agent_action_rejected'`, [pending.id])
  assert.equal(audit[0].n, 1, 'one rejection was recorded')
})

test('operators cannot read or write idempotency receipts directly', async () => {
  const { error } = await t.rpc(helper, 'ops_receipt_lookup', { p_key: 'decide-key-0002', p_actor: helper, p_operation: 'decide_action', p_request: '{}' })
  assert.ok(error, 'ops_receipt_lookup is not callable by operators')
})

test('field helpers: latest status ignores supplies-only updates and flags a blocked team', async () => {
  const { latestFieldStatus, isTeamBlocked, suppliesFor, fieldReportsFor } = await import('../src/features/ops/model.ts')
  const field = {
    reports: [
      { id: 3, order_id: 'ORD-1', status: 'supplies' },
      { id: 2, order_id: 'ORD-1', status: 'blocked', note: 'Bridge out' },
      { id: 1, order_id: 'ORD-1', status: 'en_route' },
      { id: 4, order_id: 'ORD-9', status: 'on_scene' },
    ],
    supplies: [{ unitId: 'UNIT-1', items: { fuel_litres: 20 }, version: 3 }],
  }
  assert.equal(latestFieldStatus(field, 'ORD-1').id, 2)
  assert.equal(isTeamBlocked(field, 'ORD-1'), true)
  assert.equal(isTeamBlocked(field, 'ORD-9'), false)
  assert.equal(isTeamBlocked(null, 'ORD-1'), false)
  assert.equal(fieldReportsFor(field, 'ORD-1').length, 3)
  assert.equal(suppliesFor(field, 'UNIT-1').version, 3)
  assert.equal(suppliesFor(field, 'UNIT-2'), null)
})

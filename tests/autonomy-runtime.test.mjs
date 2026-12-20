// End-to-end tests of the autonomy runtime: the real migrations in PGlite, the
// real worker runtime and the four agents (NIRIKSHA, TATPAR, RAKSHA, SANDESH).
// The worker talks to the database only through the same RPCs it uses in
// production, here called as service_role.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer, validateComposition } from '../worker/composer.ts'
import { rankUnits, requiredCapabilities } from '../worker/agents/raksha.ts'
import { scoreRisk } from '../worker/agents/niriksha.ts'
import { validateProposal } from '../packages/contracts/index.ts'

let t
let admin
let helper
let citizen

/** AgentDb over PGlite, as service_role. Top-level arrays become Postgres array literals. */
function agentDb() {
  return {
    async rpc(name, args) {
      const converted = Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          Array.isArray(value) ? `{${value.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',')}}` : value,
        ]),
      )
      const { data, error } = await t.rpc(null, name, converted, 'service_role')
      if (error) throw new Error(`${name}: ${error.message}`)
      return data
    },
  }
}

const log = []
const runtime = (worker = 'test-worker') => ({ db: agentDb(), composer: templateComposer, worker, log: (line) => log.push(line) })
const service = (name, args) => t.rpc(null, name, args, 'service_role')

const UDUPI_BASE = { label: 'Udupi base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.3409, longitude: 74.7421 }
const FAR_BASE = { label: 'Bengaluru base', locality: 'Bengaluru', taluk: 'Bengaluru', district: 'Bengaluru Urban', latitude: 12.9716, longitude: 77.5946 }

function simIncident(overrides = {}) {
  return {
    category: 'flooding',
    urgency: 'critical',
    summary: 'Family trapped on roof as river overflows',
    location: { label: 'Near river bank', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.43, longitude: 74.74 },
    assistanceNeeds: ['rescue', 'evacuation'],
    reportedImpacts: { peopleAffected: 6, reportedInjuries: 1, vulnerablePeople: 2, peopleTrapped: 4 },
    ...overrides,
  }
}

async function startRun(scenario) {
  const { data, error } = await service('sim_start_run', { p_scenario: scenario, p_started_by: admin })
  assert.equal(error, null)
  return data
}

async function actionsFor(target) {
  return t.query(
    `select action_type, status, resolved_mode, executed_by_kind, guard_results, args from public.agent_actions
     where target_id = $1 order by created_at, action_type`,
    [target],
  )
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Admin Meera' })
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  citizen = await t.createUser()
})

after(async () => {
  await t?.db.close()
})

test('exactly four agents and one routing table are registered', async () => {
  const agents = await t.query('select agent, native_name from public.agent_registry order by agent')
  assert.deepEqual(agents.map((a) => a.agent), ['NIRIKSHA', 'RAKSHA', 'SANDESH', 'TATPAR'])
  const routes = await t.query('select distinct agent from public.agent_routes order by agent')
  assert.deepEqual(routes.map((r) => r.agent), ['NIRIKSHA', 'RAKSHA', 'SANDESH', 'TATPAR'])
  const owners = await t.query(`select distinct split_part(action_type, '.', 1) as prefix, agent from public.execution_policies order by 1`)
  assert.ok(owners.every((o) => o.prefix === o.agent.toLowerCase()), 'each action type belongs to its agent')
})

test('simulated flood: agents chain autonomously from report to dispatch to citizen updates', async () => {
  const run = await startRun('Brahmavar river flood')
  const near = (await service('sim_create_unit', { p_run_id: run, p_unit: { name: 'Swift Water Team', agency: 'SDRF', capabilities: ['water_rescue', 'evacuation'], location: UDUPI_BASE } })).data
  const far = (await service('sim_create_unit', { p_run_id: run, p_unit: { name: 'Distant Team', agency: 'NDRF', capabilities: ['water_rescue', 'evacuation'], location: FAR_BASE } })).data
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  assert.match(incident, /^SNK-/)

  const totals = await runUntilIdle(runtime())
  assert.equal(totals.failed, 0, log.join('\n'))

  const actions = await actionsFor(incident)
  const byType = Object.fromEntries(actions.map((a) => [a.action_type, a]))
  assert.equal(byType['tatpar.assess_incident'].status, 'executed')
  assert.equal(byType['tatpar.verify_incident'].status, 'executed')
  assert.equal(byType['raksha.dispatch_unit'].status, 'executed')
  assert.equal(byType['raksha.dispatch_unit'].args.unitId, near, 'RAKSHA picks the nearest capable unit')
  assert.ok(actions.every((a) => a.resolved_mode === 'automatic' && a.executed_by_kind === 'agent'))

  const [report] = await t.query('select status, verification_status, summary from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'in_progress')
  assert.equal(report.verification_status, 'verified')
  assert.match(report.summary, /^\[SIMULATED\]/)
  const [order] = await t.query(`select unit_id, assigned_by, assigned_by_id from public.sena_dispatch_orders where incident_id = $1`, [incident])
  assert.deepEqual(order, { unit_id: near, assigned_by: 'RAKSHA agent', assigned_by_id: null })
  assert.equal((await t.query('select status from public.sena_response_units where id = $1', [far]))[0].status, 'available')

  const messages = await t.query(`select body, composed_by from public.sandesh_messages where report_id = $1 order by published_at`, [incident])
  assert.equal(messages.length, 2, 'acknowledgement and dispatch notice')
  assert.ok(messages.every((m) => m.body.startsWith('[SIMULATION]') && m.body.includes(incident)))
  assert.match(messages[1].body, /Swift Water Team has been dispatched/)

  const audit = await t.query(`select actor_kind, actor_label from public.audit_records where action = 'sena_unit_dispatched' and changed_fields ->> 'incident_id' = $1`, [incident])
  assert.deepEqual(audit, [{ actor_kind: 'agent', actor_label: 'RAKSHA agent' }])

  // The simulated field moves the mission on; SANDESH follows each step automatically.
  assert.equal((await service('sim_field_update', { p_run_id: run, p_incident_id: incident, p_stage: 'on_scene' })).data.ok, true)
  assert.equal((await service('sim_field_update', { p_run_id: run, p_incident_id: incident, p_stage: 'resolved' })).data.ok, true)
  assert.equal((await runUntilIdle(runtime())).failed, 0)
  const later = await t.query(`select body from public.sandesh_messages where report_id = $1 order by published_at`, [incident])
  assert.equal(later.length, 4)
  assert.match(later[2].body, /has reached your location/)
  assert.match(later[3].body, /mission has been completed/)
  assert.equal((await t.query('select status from public.sena_response_units where id = $1', [near]))[0].status, 'available')

  // Every event in the chain shares the incident as correlation id.
  const chain = await t.query(`select event_type from public.agent_events where correlation_id = $1 order by id`, [incident])
  assert.deepEqual(chain.map((e) => e.event_type), [
    'incident.reported', 'incident.consolidated', 'incident.assessed', 'incident.verified', 'dispatch.committed', 'dispatch.stage_changed', 'dispatch.resolved',
  ])
  await service('sim_end_run', { p_run_id: run })
})

test('real incidents: routine steps run automatically, consequential ones wait for a human', async () => {
  const realUnit = await t.createUnit({ name: 'Real Rescue Team' })
  const incident = await t.createReport(citizen)
  assert.equal((await runUntilIdle(runtime())).failed, 0, log.join('\n'))

  let actions = await actionsFor(incident)
  const assess = actions.find((a) => a.action_type === 'tatpar.assess_incident')
  const verify = actions.find((a) => a.action_type === 'tatpar.verify_incident')
  assert.equal(assess.status, 'executed', 'assessment is automatic for real incidents')
  assert.equal(verify.status, 'escalated', 'low-confidence report escalates instead of waiting silently')
  assert.ok(verify.guard_results.some((g) => g.guard === 'assessment_confident' && g.result === 'fail'))
  const [ack] = await t.query('select body from public.sandesh_messages where report_id = $1', [incident])
  assert.doesNotMatch(ack.body, /SIMULATION/, 'real messages are not labelled as simulations')

  // A helper reviews and approves the escalated verification.
  const [{ id: verifyId }] = await t.query(`select id from public.agent_actions where target_id = $1 and action_type = 'tatpar.verify_incident'`, [incident])
  const approval = await t.rpc(helper, 'agent_decide_action', { p_action_id: verifyId, p_decision: 'approve', p_reason: 'Confirmed by phone with reporter' })
  assert.equal(approval.data.ok, true, JSON.stringify(approval))
  assert.equal((await runUntilIdle(runtime())).failed, 0, log.join('\n'))

  actions = await actionsFor(incident)
  const dispatch = actions.find((a) => a.action_type === 'raksha.dispatch_unit')
  assert.ok(['awaiting_approval', 'escalated'].includes(dispatch.status), 'real dispatch is never automatic by default')
  assert.equal((await t.query('select count(*)::int as n from public.sena_dispatch_orders where incident_id = $1', [incident]))[0].n, 0)

  // Distance is unknown for this report (no coordinates), so the human picks the unit explicitly.
  const [{ id: dispatchId }] = await t.query(`select id from public.agent_actions where target_id = $1 and action_type = 'raksha.dispatch_unit'`, [incident])
  const approved = await t.rpc(helper, 'agent_decide_action', {
    p_action_id: dispatchId, p_decision: 'approve', p_reason: 'Team confirmed ready by radio', p_args_patch: { unitId: realUnit },
  })
  assert.equal(approved.data.ok, true, JSON.stringify(approved))
  const [order] = await t.query('select unit_id, assigned_by, assigned_by_id from public.sena_dispatch_orders where incident_id = $1', [incident])
  assert.deepEqual(order, { unit_id: realUnit, assigned_by: 'Helper Asha', assigned_by_id: helper })
  const [row] = await t.query('select executed_by_kind, decided_by from public.agent_actions where id = $1', [dispatchId])
  assert.deepEqual(row, { executed_by_kind: 'human', decided_by: helper })
})

test('simulated and real resources can never be mixed', async () => {
  const run = await startRun('Mixing guard')
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  await t.createUnit({ name: 'Real Unit Nearby' })
  assert.equal((await runUntilIdle(runtime())).failed, 0, log.join('\n'))

  // No simulated unit exists and real units are out of scope: RAKSHA escalates "no suitable unit"
  // (20270102000200) instead of filing a dispatch proposal without a unit.
  const raksha = (await actionsFor(incident)).filter((a) => a.action_type.startsWith('raksha.'))
  assert.ok(!raksha.some((a) => a.action_type === 'raksha.dispatch_unit'), 'no dispatch proposal without a unit')
  const noUnit = raksha.find((a) => a.action_type === 'raksha.no_suitable_unit')
  assert.equal(noUnit.status, 'escalated', 'a person must arrange the response')
  assert.ok(noUnit.args.considered.every((u) => !/Real Unit/.test(u.name)), 'real units are never considered for a simulated incident')

  const realUnit = await t.createUnit({ name: 'Real Unit Two' })
  const direct = await t.rpc(helper, 'sena_commit_assignment', {
    p_incident_id: incident, p_unit_id: realUnit, p_priority: 'high', p_mission_brief: 'Should be refused',
  })
  assert.equal(direct.data.code, 'simulation_mismatch', 'even a human cannot send a real unit to a simulated incident')
  await service('sim_end_run', { p_run_id: run })
})

test('the global cap and agent switches override policies immediately', async () => {
  const cap = (mode, user = admin) => t.rpc(user, 'set_autonomy_cap', { p_mode: mode, p_reason: 'Emergency override drill' })
  assert.equal((await cap('shadow', helper)).data.code, 'forbidden', 'only admins change the cap')
  assert.equal((await cap('shadow')).data.ok, true)

  const run = await startRun('Cap drill')
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  await runUntilIdle(runtime())
  // Under the shadow cap even NIRIKSHA's consolidation is only recorded, so nothing downstream runs.
  const [consolidate] = await actionsFor(incident)
  assert.deepEqual([consolidate.action_type, consolidate.status], ['niriksha.consolidate_report', 'shadowed'])
  assert.equal((await t.query('select count(*)::int as n from public.medha_incident_analysis where report_id = $1', [incident]))[0].n, 0, 'shadow mode changes nothing')

  assert.equal((await cap('automatic')).data.ok, true)
  assert.equal((await t.rpc(admin, 'set_agent_enabled', { p_agent: 'TATPAR', p_enabled: false, p_reason: 'Pause triage for review' })).data.ok, true)
  const second = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  await runUntilIdle(runtime())
  const secondActions = await actionsFor(second)
  assert.equal(secondActions.find((a) => a.action_type === 'niriksha.consolidate_report').status, 'executed')
  assert.equal(secondActions.find((a) => a.action_type === 'tatpar.assess_incident').status, 'shadowed', 'a disabled agent only records proposals')
  assert.equal((await t.rpc(admin, 'set_agent_enabled', { p_agent: 'TATPAR', p_enabled: true, p_reason: 'Resume triage' })).data.ok, true)

  const audit = await t.query(`select action from public.audit_records where action in ('autonomy_cap_changed', 'agent_enabled_changed') order by created_at`)
  assert.equal(audit.length, 4)
  await service('sim_end_run', { p_run_id: run })
})

test('NIRIKSHA turns observations into risk events and SANDESH alerts the district', async () => {
  const run = await startRun('Monsoon cloudburst')
  const observation = (await service('niriksha_record_observation', {
    p_source: 'Simulated rain gauge', p_district: 'Udupi', p_latitude: 13.34, p_longitude: 74.74,
    p_observed_at: new Date().toISOString(),
    p_metrics: { precipitation_mm: 22, precipitation_24h_mm: 180, wind_speed_kmh: 30, river_level_m: 7.2, river_danger_level_m: 7 },
    p_simulation_run_id: run,
  })).data
  assert.equal((await runUntilIdle(runtime())).failed, 0, log.join('\n'))

  const [risk] = await t.query('select level, score from public.niriksha_risk_assessments where observation_id = $1', [observation])
  assert.equal(risk.level, 'severe')
  const [alert] = await t.query(`select body, audience from public.sandesh_messages where audience = 'public' and simulation_run_id = $1`, [run])
  assert.match(alert.body, /^\[SIMULATION\] SEVERE flood risk for Udupi district/)

  // A stale observation is not turned into a risk automatically.
  const stale = (await service('niriksha_record_observation', {
    p_source: 'Simulated rain gauge', p_district: 'Udupi', p_latitude: 13.34, p_longitude: 74.74,
    p_observed_at: new Date(Date.now() - 6 * 3600_000).toISOString(), p_metrics: { precipitation_24h_mm: 10 }, p_simulation_run_id: run,
  })).data
  await runUntilIdle(runtime())
  const [action] = await actionsFor(stale)
  assert.equal(action.status, 'escalated')
  assert.ok(action.guard_results.some((g) => g.guard === 'observation_fresh' && g.result === 'fail'))
  await service('sim_end_run', { p_run_id: run })
})

test('proposals are idempotent and only the owning agent may propose an action', async () => {
  const run = await startRun('Idempotency')
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  const propose = (agent, key) => service('agent_propose_action', {
    p_task_id: null, p_agent: agent, p_action_type: 'tatpar.assess_incident', p_target_id: incident,
    p_args: { reportId: incident }, p_rationale: 'test', p_idempotency_key: key,
  })
  const first = (await propose('TATPAR', 'idem-1')).data
  const second = (await propose('TATPAR', 'idem-1')).data
  assert.equal(first.status, 'executed')
  assert.equal(second.duplicate, true)
  assert.equal(second.actionId, first.actionId)
  assert.equal((await t.query(`select count(*)::int as n from public.agent_actions where idempotency_key = 'idem-1'`))[0].n, 1)
  assert.equal((await propose('RAKSHA', 'idem-2')).data.code, 'action_not_permitted')

  for (const name of ['agent_propose_action', 'agent_claim_tasks', 'sim_start_run', 'agent_incident_context']) {
    const { error } = await t.rpc(helper, name, {})
    assert.ok(error, `${name} is not callable by authenticated users`)
  }
  await service('sim_end_run', { p_run_id: run })
})

test('leases recover crashed workers, failures back off, and exhausted tasks are dead-lettered', async () => {
  const run = await startRun('Worker crash')
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  const claimed = (await service('agent_claim_tasks', { p_worker: 'crashing-worker', p_agents: '{NIRIKSHA}', p_limit: 1, p_lease_seconds: 30 })).data
  assert.equal(claimed.length, 1)
  // The worker dies; its lease expires.
  await t.query(`update public.agent_tasks set lease_expires_at = now() - interval '1 second' where id = $1`, [claimed[0].taskId])
  await runUntilIdle(runtime('replacement-worker'))
  const [task] = await t.query('select status, attempt, lease_owner from public.agent_tasks where id = $1', [claimed[0].taskId])
  assert.deepEqual(task, { status: 'succeeded', attempt: 2, lease_owner: null })
  assert.equal((await actionsFor(incident)).filter((a) => a.action_type === 'niriksha.consolidate_report').length, 1, 'no duplicate consolidation')
  assert.equal((await actionsFor(incident)).filter((a) => a.action_type === 'tatpar.assess_incident').length, 1, 'no duplicate assessment')
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_incident_reports where report_id = $1', [incident]))[0].n, 1)

  // Failures retry with backoff, then go dead with an event.
  const event = (await t.query(`select id from public.agent_events where event_type = 'incident.reported' and aggregate_id = $1`, [incident]))[0].id
  const [{ id: taskId }] = await t.query(
    `insert into public.agent_tasks (agent, event_id, correlation_id, max_attempts) values ('TATPAR', $1, 'test', 2) returning id`, [event])
  for (const expected of ['pending', 'dead']) {
    await t.query(`update public.agent_tasks set run_after = now() where id = $1`, [taskId])
    await service('agent_claim_tasks', { p_worker: 'w', p_agents: '{TATPAR}', p_limit: 5, p_lease_seconds: 30 })
    assert.equal((await service('agent_fail_task', { p_task_id: taskId, p_worker: 'w', p_error: 'boom', p_retryable: true })).data, expected)
  }
  const [backoff] = await t.query('select status, last_error from public.agent_tasks where id = $1', [taskId])
  assert.deepEqual(backoff, { status: 'dead', last_error: 'boom' })
  assert.equal((await t.query(`select count(*)::int as n from public.agent_events where event_type = 'task.dead' and aggregate_id = $1`, [String(taskId)]))[0].n, 1)
  await service('sim_end_run', { p_run_id: run })
})

test('a unit taken between planning and execution is never dispatched; the decision escalates', async () => {
  const run = await startRun('Race')
  const alpha = (await service('sim_create_unit', { p_run_id: run, p_unit: { name: 'Alpha', agency: 'SDRF', capabilities: ['water_rescue'], location: UDUPI_BASE } })).data
  const incident = (await service('sim_create_incident', { p_run_id: run, p_owner_id: citizen, p_report: simIncident() })).data
  await runUntilIdle({ ...runtime(), agents: ['NIRIKSHA', 'TATPAR', 'SANDESH'] })

  // Another operator takes Alpha after RAKSHA has read the candidates but before it proposes.
  const base = agentDb()
  const racing = {
    async rpc(name, args) {
      if (name === 'agent_propose_action' && args.p_action_type === 'raksha.dispatch_unit') {
        await t.query(`update public.sena_response_units set status = 'rest' where id = $1`, [alpha])
      }
      return base.rpc(name, args)
    },
  }
  assert.equal((await runUntilIdle({ ...runtime(), db: racing, agents: ['RAKSHA'] })).failed, 0, log.join('\n'))
  const dispatch = (await actionsFor(incident)).find((a) => a.action_type === 'raksha.dispatch_unit')
  assert.equal(dispatch.status, 'escalated')
  assert.ok(dispatch.guard_results.some((g) => g.guard === 'unit_available' && g.result === 'fail'))
  assert.equal((await t.query('select count(*)::int as n from public.sena_dispatch_orders where incident_id = $1', [incident]))[0].n, 0)
  await service('sim_end_run', { p_run_id: run })
})

test('agent logic: ranking, risk scoring, contracts and message validation', () => {
  const required = requiredCapabilities('flooding', ['medical'])
  assert.deepEqual(required, ['water_rescue', 'evacuation', 'medical_triage'])
  const ranked = rankUnits([
    { id: 'A', name: 'A', agency: 'SDRF', capabilities: ['water_rescue'], personnelCount: 4, distanceKm: 5 },
    { id: 'B', name: 'B', agency: 'SDRF', capabilities: ['water_rescue', 'evacuation'], personnelCount: 4, distanceKm: 30 },
    { id: 'C', name: 'C', agency: 'SDRF', capabilities: ['supply_distribution'], personnelCount: 9, distanceKm: 1 },
  ], required)
  assert.deepEqual(ranked.map((u) => u.id), ['B', 'A'], 'capability match first, unsuitable units excluded')

  assert.equal(scoreRisk({ precipitation_24h_mm: 5 }).level, 'low')
  assert.equal(scoreRisk({ precipitation_24h_mm: 140 }).level, 'high')

  assert.deepEqual(validateProposal('SANDESH', { actionType: 'raksha.dispatch_unit', targetId: 'x', args: {}, rationale: '', idempotencyKey: 'k' })
    .filter((p) => p.includes('may not propose')).length, 1)

  const request = { template: 'Help is on the way for SNK-0042: Team A has been dispatched.', audience: 'citizen', mustInclude: ['SNK-0042'], facts: { reportId: 'SNK-0042' } }
  assert.deepEqual(validateComposition('Team A is on its way to you (SNK-0042).', request), [])
  assert.ok(validateComposition('Team A will arrive in 15 minutes for SNK-0042.', request).some((p) => p.includes('15')), 'invented numbers are rejected')
  assert.ok(validateComposition('Team A is on its way.', request).some((p) => p.includes('SNK-0042')), 'dropped facts are rejected')
})

test('the agents API applies human decisions through audited RPCs and keeps simulation admin-only', async () => {
  const { createAgentsHandler } = await import('../api/agents/index.ts')
  const { EventEmitter } = await import('node:events')
  const call = async (userId, role, body) => {
    const req = new EventEmitter()
    Object.assign(req, { method: 'POST', url: '/api/agents', headers: { host: 'abhedya.test' }, body })
    let raw = ''
    const res = { statusCode: 200, setHeader() {}, end(chunk) { if (chunk) raw += String(chunk) } }
    const serviceDb = { rpc: (name, args) => t.rpc(null, name, args, 'service_role') }
    await createAgentsHandler(async () => ({ userId, role, displayName: 'x', db: t.clientFor(userId), adminDb: serviceDb }))(req, res)
    return { status: res.statusCode, body: JSON.parse(raw || '{}') }
  }

  assert.equal((await call(helper, 'helper', { operation: 'simulate' })).status, 403)
  const started = await call(admin, 'admin', { operation: 'simulate' })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  assert.equal(started.body.simulated, true)
  assert.equal(started.body.incidents.length, 3, 'two incidents plus a duplicate report of the first')
  const units = await t.query('select name, simulation_run_id from public.sena_response_units where simulation_run_id = $1', [started.body.runId])
  assert.ok(units.length === 3 && units.every((u) => u.name.startsWith('[SIM] ')))

  assert.equal((await runUntilIdle(runtime())).failed, 0, log.join('\n'))
  const orders = await t.query(
    `select o.unit_name from public.sena_dispatch_orders o join public.sanket_reports r on r.id = o.incident_id
     where r.simulation_run_id = $1 order by o.incident_id`, [started.body.runId])
  assert.deepEqual(orders.map((o) => o.unit_name), ['[SIM] Swift Water Rescue Team', '[SIM] Medical Response Team'],
    'the duplicate report gets no dispatch of its own')
  const [first, , duplicate] = started.body.incidents
  const membership = await t.query(
    `select report_id, role, incident_id from public.niriksha_incident_reports where report_id = any($1::text[]) and ended_at is null order by report_id`,
    [`{${first},${duplicate}}`])
  assert.equal(membership.length, 2)
  assert.equal(membership[0].incident_id, membership[1].incident_id, 'the duplicate is linked to the first report\'s incident')
  assert.deepEqual(membership.map((m) => [m.report_id, m.role]), [[first, 'primary'], [duplicate, 'linked']])
  const notices = await t.query(`select body from public.sandesh_messages where report_id = $1 order by published_at`, [duplicate])
  assert.match(notices[0].body, new RegExp(`linked to incident ${membership[0].incident_id}`))
  assert.ok(notices.some((n) => /Swift Water Rescue Team has been dispatched/.test(n.body)), 'the linked citizen hears about the dispatch')

  assert.equal((await call(helper, 'helper', { operation: 'set_cap', mode: 'shadow', reason: 'Not allowed for helpers' })).status, 403)
  const bad = await call(helper, 'helper', { operation: 'decide', actionId: '00000000-0000-0000-0000-000000000000', decision: 'approve', reason: 'Looks right to me', idempotencyKey: 'decide-unknown-01' })
  assert.equal(bad.status, 404)
  await service('sim_end_run', { p_run_id: started.body.runId })
})

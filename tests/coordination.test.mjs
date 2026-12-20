// Coordination Intelligence (src/features/ops/coordination.ts): coverage, demand against
// supply, competition and RAKSHA's own explanations across active incidents. Pure and
// read-only: built from the operations snapshot with RAKSHA's shared rules.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildIncidents, EMPTY_SNAPSHOT, isolateSnapshot } from '../src/features/ops/model.ts'
import { buildCoordination } from '../src/features/ops/coordination.ts'
import { explainUnits, rankUnits, requiredCapabilities } from '../worker/agents/raksha.ts'
import * as shared from '../packages/raksha-rules/index.ts'

const T0 = '2026-12-20T10:00:00.000Z'
const at = (m) => new Date(Date.parse(T0) + m * 60_000).toISOString()
const BASE = { latitude: 13.43, longitude: 74.74 }

function report(id, { category = 'flooding', needs = ['rescue'], km = 0, summary, verified = true, status = 'under_review' } = {}) {
  return {
    id, reportType: 'sos', category, urgency: 'high', status, createdAt: at(0), updatedAt: at(0),
    location: { label: 'x', locality: 'Test', taluk: 'Udupi', district: 'Udupi', latitude: BASE.latitude + km / 111, longitude: BASE.longitude },
    assistanceNeeds: needs, summary: summary ?? `Summary ${id}`, details: null, assignedTo: null,
    provenance: { sourceMode: 'user_submission', sourceLabel: null, note: null }, originKind: 'user_submission',
    verificationStatus: verified ? 'verified' : 'unverified',
  }
}
function unit(id, capabilities, { status = 'available', km = 1, assigned = null, run = null, name } = {}) {
  return {
    id, name: name ?? `Unit ${id}`, agency: 'SDRF', call_sign: id, status, capabilities, personnel_count: 4, assigned_incident_id: assigned,
    current_location: { latitude: BASE.latitude + km / 111, longitude: BASE.longitude }, base_location: null, simulation_run_id: run,
  }
}
/** incidents: [{ id, report, priority, incidentStatus, run }] */
function world({ incidents, units = [], orders = [], actions = [] }) {
  return {
    ...EMPTY_SNAPSHOT,
    reports: incidents.map((i) => i.report),
    analyses: [],
    incidents: incidents.map((i, n) => ({ id: i.id, status: i.incidentStatus ?? 'open', primary_membership_id: n + 1, simulation_run_id: i.run ?? null, priority_snapshot: i.priority ?? 'high', created_by_kind: 'agent', created_at: at(0) })),
    memberships: incidents.map((i, n) => ({ id: n + 1, incident_id: i.id, report_id: i.report.id, role: 'primary', cause: 'new', previous_membership_id: null, linked_by_kind: 'agent', linked_by_label: 'NIRIKSHA', score: null, reasons: null, linked_at: at(0), ended_at: null, end_reason: null })),
    orders, links: orders.map((o) => ({ order_id: o.id, incident_id: incidents.find((i) => i.report.id === o.incident_id)?.id, order_priority: o.priority })),
    units, actions, candidates: [], messages: [], events: [],
  }
}
const order = (id, reportId, unitId, status = 'en_route') => ({ id, incident_id: reportId, unit_id: unitId, unit_name: `Unit ${unitId}`, status, priority: 'high', mission_brief: 'm', dispatched_at: at(1), updated_at: at(1), assigned_by: 'Officer', assigned_by_id: 'x', field_logs: [] })
const rakshaAction = (id, type, target, status, extra = {}) => ({ id, agent: 'RAKSHA', action_type: type, target_id: target, args: {}, rationale: `RAKSHA rationale ${id}`, simulated: false, simulation_run_id: null, correlation_id: null, resolved_mode: 'supervised', guard_results: [], status, result: null, error: null, executed_by_kind: null, decided_at: null, decision_reason: null, created_at: at(extra.minute ?? 5), ...extra })
const picture = (s, mode = 'qa') => {
  const isolated = isolateSnapshot(s, mode).snapshot
  return buildCoordination(buildIncidents(isolated), isolated.units ?? [], isolated.actions ?? [])
}
const row = (p, id) => p.coverage.find((r) => r.incidentId === id)

test('RAKSHA rules are one implementation, shared by the worker and the screen', () => {
  assert.equal(requiredCapabilities, shared.requiredCapabilities)
  assert.equal(rankUnits, shared.rankUnits)
  assert.equal(explainUnits, shared.explainUnits)
})

test('1. several incidents with enough resources: every one has its own full match, no conflict', () => {
  const p = picture(world({
    incidents: [
      { id: 'INC-1', report: report('SNK-1'), priority: 'critical' },
      { id: 'INC-2', report: report('SNK-2', { category: 'medical_assistance', needs: ['medical'], km: 5 }), priority: 'high' },
    ],
    units: [unit('U-BOAT', ['water_rescue', 'evacuation'], { km: 1 }), unit('U-MED', ['medical_triage'], { km: 5 })],
  }))
  assert.equal(p.active, 2)
  assert.deepEqual(p.byPriority, { critical: 1, high: 1, medium: 0, low: 0, unassessed: 0 })
  assert.equal(row(p, 'INC-1').state, 'ready')
  assert.equal(row(p, 'INC-1').bestUnit.id, 'U-BOAT')
  assert.equal(row(p, 'INC-2').bestUnit.id, 'U-MED')
  assert.deepEqual(p.conflicts, [])
  assert.deepEqual(p.uncovered, [])
  assert.ok(p.capabilities.every((c) => c.shortage === 0))
})

test('2. incidents competing for one capability: same best unit and a shortage, never preempted', () => {
  const s = world({
    incidents: [
      { id: 'INC-1', report: report('SNK-1'), priority: 'critical' },
      { id: 'INC-2', report: report('SNK-2', { km: 2 }), priority: 'high' },
      { id: 'INC-3', report: report('SNK-3', { km: 4 }), priority: 'medium' },
    ],
    units: [unit('U-BOAT', ['water_rescue', 'evacuation']), unit('U-BUSY', ['water_rescue', 'evacuation'], { status: 'deployed', assigned: 'SNK-X' })],
  })
  const before = JSON.stringify(s)
  const p = picture(s)
  assert.equal(JSON.stringify(s), before, 'the snapshot is not modified')
  const same = p.conflicts.find((c) => c.kind === 'same_unit')
  assert.equal(same.unit.id, 'U-BOAT')
  assert.deepEqual(same.incidents.map((i) => i.incidentId).sort(), ['INC-1', 'INC-2', 'INC-3'])
  const short = p.conflicts.find((c) => c.kind === 'capability_shortage' && c.capability === 'water_rescue')
  assert.equal(short.demand, 3)
  assert.equal(short.available, 1)
  assert.match(short.statement, /3 incidents without a unit need water_rescue; 1 available unit has it \(short by 2\)/)
  const cap = p.capabilities.find((c) => c.capability === 'water_rescue')
  assert.deepEqual([cap.demand, cap.available, cap.deployed, cap.shortage], [3, 1, 1, 2])
  for (const id of ['INC-1', 'INC-2', 'INC-3']) {
    assert.equal(row(p, id).state, 'competing')
    assert.ok(row(p, id).reasons.some((r) => /U-BOAT|Unit U-BOAT/.test(r)))
  }
  assert.equal(row(p, 'INC-1').allocation, null, 'nothing is allocated by the picture')
  assert.deepEqual(p.coverage.slice(0, 3).map((r) => r.incidentId), ['INC-1', 'INC-2', 'INC-3'], 'highest priority first within the same state')
})

test('3. no suitable available unit: exact reasons per unit and next steps, from RAKSHA rules', () => {
  const p = picture(world({
    incidents: [{ id: 'INC-1', report: report('SNK-1'), priority: 'critical' }],
    units: [
      unit('U-MED', ['medical_triage']),
      unit('U-BUSY', ['water_rescue'], { status: 'deployed', assigned: 'SNK-9' }),
      unit('U-REST', ['water_rescue', 'evacuation'], { status: 'rest' }),
    ],
    actions: [rakshaAction('a1', 'raksha.no_suitable_unit', 'SNK-1', 'escalated')],
  }))
  const r = row(p, 'INC-1')
  assert.equal(r.state, 'no_suitable_unit')
  assert.equal(r.reasons[0], 'No available unit in this dataset has water_rescue or evacuation')
  const by = Object.fromEntries(r.considered.map((u) => [u.id, u.reasons.join('; ')]))
  assert.equal(by['U-BUSY'], 'deployed on SNK-9; missing evacuation')
  assert.equal(by['U-REST'], 'resting or under maintenance')
  assert.equal(by['U-MED'], 'has none of the required capabilities (water_rescue, evacuation)')
  assert.ok(r.nextSteps.some((s) => /Free Unit U-BUSY/.test(s)))
  assert.equal(r.raksha.actionType, 'raksha.no_suitable_unit')
  assert.equal(r.raksha.pending, true)
  assert.equal(r.raksha.rationale, 'RAKSHA rationale a1', 'RAKSHA explanation shown as recorded')
  assert.equal(p.uncovered[0].incidentId, 'INC-1')
})

test('4. unavailable units are counted apart and never offered', () => {
  const p = picture(world({
    incidents: [{ id: 'INC-1', report: report('SNK-1') }],
    units: [unit('U-REST', ['water_rescue', 'evacuation'], { status: 'rest' }), unit('U-OK', ['water_rescue'], { km: 3 })],
  }))
  assert.deepEqual(p.units, { total: 2, available: 1, deployed: 0, unavailable: 1 })
  const r = row(p, 'INC-1')
  assert.equal(r.bestUnit.id, 'U-OK', 'a resting unit is never the best match')
  assert.equal(r.state, 'partial')
  assert.deepEqual(r.bestUnit.missing, ['evacuation'])
  assert.match(r.reasons[0], /Best available unit Unit U-OK is missing evacuation/)
})

test('5. datasets never share resources: live, test fixtures and each simulation run apart', () => {
  const s = world({
    incidents: [
      { id: 'INC-L', report: report('SNK-L') },
      { id: 'INC-T', report: report('SNK-T', { summary: '[STG] Fixture flood' }) },
      { id: 'INC-S1', report: report('SNK-S1'), run: 'run-1' },
      { id: 'INC-S2', report: report('SNK-S2'), run: 'run-2' },
    ],
    units: [
      unit('U-LIVE', ['water_rescue', 'evacuation']),
      unit('UNIT-STGTEST-1', ['water_rescue', 'evacuation']),
      unit('UNIT-SIM-1', ['water_rescue', 'evacuation'], { run: 'run-1' }),
    ],
  })
  const p = picture(s, 'qa')
  assert.equal(row(p, 'INC-L').bestUnit.id, 'U-LIVE')
  assert.equal(row(p, 'INC-T').bestUnit.id, 'UNIT-STGTEST-1')
  assert.equal(row(p, 'INC-S1').bestUnit.id, 'UNIT-SIM-1')
  assert.equal(row(p, 'INC-S2').state, 'no_suitable_unit', 'another run\'s unit is never offered')
  assert.equal(row(p, 'INC-S2').reasons[0], 'No response units exist in this dataset')
  assert.deepEqual(p.conflicts, [], 'one unit per pool: no false competition across datasets')
  const live = picture(s, 'live_demo')
  assert.ok(!live.coverage.some((r) => r.incidentId === 'INC-T'), 'fixtures are not shown on the live screen')
  assert.ok(!live.capabilities.some((c) => c.pool === 'test_fixture'))
})

test('6. resolved and closed incidents are not demand; a cancelled order does not cover an incident', () => {
  const p = picture(world({
    incidents: [
      { id: 'INC-RES', report: report('SNK-RES', { status: 'resolved' }), incidentStatus: 'resolved' },
      { id: 'INC-CLOSED', report: report('SNK-CL', { status: 'closed' }), incidentStatus: 'closed' },
      { id: 'INC-CANC', report: report('SNK-CA') },
      { id: 'INC-DISP', report: report('SNK-DI', { km: 2 }) },
    ],
    units: [unit('U-BOAT', ['water_rescue', 'evacuation']), unit('U-OUT', ['water_rescue', 'evacuation'], { status: 'deployed', assigned: 'SNK-DI' })],
    orders: [order('DSP-C', 'SNK-CA', 'U-BOAT', 'cancelled'), order('DSP-R', 'SNK-RES', 'U-BOAT', 'resolved'), order('DSP-D', 'SNK-DI', 'U-OUT', 'en_route')],
  }))
  assert.equal(p.active, 2)
  assert.ok(!p.coverage.some((r) => ['INC-RES', 'INC-CLOSED'].includes(r.incidentId)))
  assert.equal(row(p, 'INC-CANC').state, 'ready', 'cancelled: back in demand, U-BOAT is free')
  assert.deepEqual(row(p, 'INC-DISP').allocation, { orderId: 'DSP-D', unitId: 'U-OUT', unitName: 'Unit U-OUT', status: 'en_route' })
  const cap = p.capabilities.find((c) => c.capability === 'water_rescue')
  assert.equal(cap.demand, 1, 'only the cancelled incident needs a unit')
})

test('7. covered incidents keep their allocation; pending RAKSHA recommendations are flagged, not applied', () => {
  const p = picture(world({
    incidents: [{ id: 'INC-1', report: report('SNK-1'), priority: 'high' }, { id: 'INC-2', report: report('SNK-2', { verified: false, km: 3 }) }],
    units: [unit('U-OUT', ['water_rescue', 'evacuation'], { status: 'deployed', assigned: 'SNK-1' }), unit('U-SPARE', ['water_rescue', 'evacuation'], { km: 8 })],
    orders: [order('DSP-1', 'SNK-1', 'U-OUT', 'dispatched')],
    actions: [
      rakshaAction('old', 'raksha.dispatch_unit', 'SNK-1', 'executed', { minute: 2 }),
      rakshaAction('rec', 'raksha.reassign_unit', 'SNK-1', 'awaiting_approval', { minute: 9 }),
    ],
  }))
  const r = row(p, 'INC-1')
  assert.equal(r.state, 'covered')
  assert.equal(r.allocation.unitId, 'U-OUT', 'the existing assignment stays as it is')
  assert.equal(r.raksha.id, 'rec', 'latest RAKSHA action')
  assert.equal(r.pendingRecommendation.actionType, 'raksha.reassign_unit')
  assert.match(r.reasons.join(' '), /replacement unit is waiting for a person/)
  assert.ok(p.uncovered.some((x) => x.incidentId === 'INC-1'), 'a covered incident with a pending recommendation still needs attention')
  const u = row(p, 'INC-2')
  assert.ok(u.reasons.some((x) => /Not verified yet/.test(x)))
})

test('what-if comparison: live now against the run, per copied incident, using the same rules', async () => {
  const { compareWhatIf, whatIfRuns } = await import('../src/features/ops/whatif.ts')
  const s = world({
    incidents: [
      { id: 'INC-1', report: report('SNK-1'), priority: 'high' },
      { id: 'INC-50', report: report('SNK-50', { summary: '[SIMULATED] Copy of INC-1' }), priority: 'high', run: 'run-w' },
      { id: 'INC-51', report: report('SNK-51', { summary: '[SIMULATED] What-if: new critical incident', km: 2 }), priority: 'critical', run: 'run-w' },
    ],
    units: [unit('U-LIVE', ['water_rescue', 'evacuation']), unit('UNIT-SIM-A', ['water_rescue', 'evacuation'], { run: 'run-w' })],
    actions: [rakshaAction('w1', 'raksha.dispatch_unit', 'SNK-51', 'awaiting_approval', { simulated: true, simulation_run_id: 'run-w' })],
  })
  const run = { id: 'run-w', scenario: 'What-if: new_critical_incident', status: 'running', started_at: T0, notes: { whatif: {
    kind: 'new_critical_incident', params: {}, copiedAt: T0, units: { 'U-LIVE': 'UNIT-SIM-A' }, reports: { 'SNK-1': 'SNK-50' },
    incidents: { 'SNK-50': 'INC-1' }, copiedOrders: 0, restedBusyUnits: 0, injected: { reportId: 'SNK-51' } } } }
  assert.deepEqual(whatIfRuns([run, { id: 'other', scenario: 'x', status: 'running', started_at: T0, notes: {} }]).map((r) => r.id), ['run-w'])
  const tasks = [{ id: 1, agent: 'RAKSHA', event_id: 1, status: 'pending', attempt: 0, max_attempts: 3, last_error: null, simulation_run_id: 'run-w', created_at: T0, updated_at: T0 }]
  const c = compareWhatIf(run, buildIncidents(s), s.units, s.actions, tasks)
  assert.equal(c.before.active, 1, 'before: live only')
  assert.equal(c.after.active, 2, 'after: the run only')
  assert.equal(c.before.conflicts.length, 0)
  assert.equal(c.after.conflicts.find((x) => x.kind === 'same_unit').unit.id, 'UNIT-SIM-A', 'the new incident competes for the only copied unit')
  const added = c.changes.find((x) => x.injected)
  assert.equal(added.reportId, 'SNK-51')
  const copy = c.changes.find((x) => x.liveIncidentId === 'INC-1')
  assert.deepEqual([copy.before, copy.after], ['ready', 'competing'])
  assert.equal(c.proposals[0].pending, true)
  assert.equal(c.waitingTasks, 1)
})

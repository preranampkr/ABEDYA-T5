// View model of the operations workspace: incidents are assembled from backend rows
// only, proposals are never presented as executed, and simulated records stay marked.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  actionStatus, buildIncidents, chamberState, buildTimeline, compareIncidents, EMPTY_SNAPSHOT, freshness, incidentOfReport,
  inScope, isPendingDecision, latestAssessments, latestRiskByDistrict, reportSimulation, summariseAgents, reportsToMatch } from '../src/features/ops/model.ts'

const T0 = '2026-12-19T10:00:00.000Z'
const at = (minutes) => new Date(Date.parse(T0) + minutes * 60_000).toISOString()

function report(id, extra = {}) {
  return {
    id, reportType: 'sos', category: 'flooding', urgency: 'high', status: 'submitted', createdAt: at(0), updatedAt: at(0),
    location: { label: 'x', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.43, longitude: 74.74 },
    assistanceNeeds: ['rescue'], summary: `Summary ${id}`, details: null, assignedTo: null,
    provenance: { sourceMode: 'user_submission', sourceLabel: null, note: null }, originKind: 'user_submission', verificationStatus: 'verified', ...extra,
  }
}
const membership = (id, incident, reportId, role, extra = {}) => ({
  id, incident_id: incident, report_id: reportId, role, cause: role === 'primary' ? 'new' : 'linked', previous_membership_id: null,
  linked_by_kind: 'agent', linked_by_label: 'NIRIKSHA agent', score: null, reasons: null, linked_at: at(id), ended_at: null, end_reason: null, ...extra,
})
const action = (id, status, extra = {}) => ({
  id, agent: 'RAKSHA', action_type: 'raksha.dispatch_unit', target_id: 'SNK-1', args: {}, rationale: 'r', simulated: false, simulation_run_id: null,
  correlation_id: null, resolved_mode: 'escalation', guard_results: [], status, result: null, error: null, executed_by_kind: null,
  decided_at: null, decision_reason: null, created_at: at(5), ...extra,
})

function snapshot() {
  return {
    ...EMPTY_SNAPSHOT,
    reports: [report('SNK-1'), report('SNK-2', { createdAt: at(2) }), report('SNK-3'), report('SNK-9', { provenance: { sourceMode: 'x', sourceLabel: 'Simulation run abc', note: null } })],
    analyses: [{ report_id: 'SNK-1', algorithm_version: 'v1', suggested_priority: 'high', score: 60, confidence: 0.8, factors: {}, assessed_at: at(1) }],
    incidents: [
      { id: 'INC-0001', status: 'open', primary_membership_id: 1, simulation_run_id: null, priority_snapshot: 'high', created_by_kind: 'agent', created_at: at(0) },
      { id: 'INC-0002', status: 'open', primary_membership_id: 4, simulation_run_id: 'run-1', priority_snapshot: 'critical', created_by_kind: 'agent', created_at: at(0) },
    ],
    memberships: [
      membership(1, 'INC-0001', 'SNK-1', 'primary'),
      membership(2, 'INC-0001', 'SNK-2', 'linked', { score: 0.91 }),
      membership(3, 'INC-0001', 'SNK-3', 'linked', { ended_at: at(9), end_reason: 'unlinked' }),
      membership(4, 'INC-0002', 'SNK-3', 'primary', { cause: 'unlinked_new', previous_membership_id: 3 }),
    ],
    orders: [
      { id: 'DSP-OLD', incident_id: 'SNK-1', unit_id: 'U1', unit_name: 'Boat 1', status: 'reassigned', priority: 'high', mission_brief: 'm', dispatched_at: at(3), updated_at: at(4), assigned_by: 'Helper', assigned_by_id: 'h', field_logs: [] },
      { id: 'DSP-NEW', incident_id: 'SNK-1', unit_id: 'U2', unit_name: 'Boat 2', status: 'en_route', priority: 'high', mission_brief: 'm', dispatched_at: at(4), updated_at: at(6), assigned_by: 'Helper', assigned_by_id: 'h', field_logs: [{ id: 'l1', at: at(7), by: 'Field', text: 'On the way', stage: 'en_route' }] },
      { id: 'DSP-UNLINKED', incident_id: 'SNK-9', unit_id: 'U3', unit_name: 'Boat 3', status: 'dispatched', priority: 'low', mission_brief: 'm', dispatched_at: at(4), updated_at: at(4), assigned_by: 'Helper', assigned_by_id: 'h', field_logs: [] },
    ],
    links: [{ order_id: 'DSP-OLD', incident_id: 'INC-0001', order_priority: 'high' }, { order_id: 'DSP-NEW', incident_id: 'INC-0001', order_priority: 'high' }],
    actions: [
      action('a1', 'escalated', { target_id: 'SNK-2' }),
      action('a2', 'shadowed'),
      action('a3', 'executed', { agent: 'TATPAR', action_type: 'tatpar.verify_incident' }),
      action('a4', 'awaiting_approval', { action_type: 'niriksha.replace_primary', agent: 'NIRIKSHA', target_id: 'INC-0002', args: { incidentId: 'INC-0002', newReportId: 'SNK-3' }, simulated: true }),
    ],
    messages: [{ id: 'm1', audience: 'citizen', report_id: 'SNK-3', district: null, language: 'en', body: 'Help is coming', composed_by: 'template', simulation_run_id: null, action_id: null, incident_id: 'INC-0001', source_event_id: 1, logical_key: 'k', published_at: at(8) }],
    events: [
      { id: 1, event_type: 'incident.assessed', aggregate_id: 'SNK-1', payload: { priority: 'high' }, correlation_id: null, simulation_run_id: null, created_at: at(1) },
      { id: 2, event_type: 'incident.assessed', aggregate_id: 'SNK-77', payload: {}, correlation_id: null, simulation_run_id: null, created_at: at(1) },
    ],
  }
}

test('incidents are assembled from memberships, links, actions and messages', () => {
  const [one, two] = buildIncidents(snapshot())
  assert.equal(one.primary.membership.report_id, 'SNK-1')
  assert.deepEqual(one.members.map((m) => m.membership.report_id), ['SNK-1', 'SNK-2'], 'ended memberships are history, not members')
  assert.deepEqual(one.history.map((m) => m.report_id), ['SNK-1', 'SNK-2', 'SNK-3'])
  assert.equal(one.primary.analysis.score, 60)
  assert.deepEqual(one.orders.map((o) => o.id), ['DSP-NEW', 'DSP-OLD'], 'orders reach an incident only through dispatch links')
  assert.equal(one.activeOrder.id, 'DSP-NEW')
  assert.deepEqual(one.pendingDecisions.map((a) => a.id), ['a1'], 'escalations on a linked report count; shadowed and executed do not')
  assert.deepEqual(one.messages.map((m) => m.id), ['m1'], 'a message sent before an unlink stays in the incident history')
  assert.equal(one.simulated, false)
  assert.equal(two.simulated, true)
  assert.equal(two.primary.membership.report_id, 'SNK-3')
  assert.deepEqual(two.pendingDecisions.map((a) => a.id), ['a4'], 'actions targeting the incident id count')
  assert.equal(two.activeOrder, null)
})

test('a proposal is never presented as executed', () => {
  for (const status of ['shadowed', 'proposed', 'escalated', 'awaiting_approval', 'failed', 'rejected', 'cancelled', 'something_new']) {
    assert.notEqual(actionStatus(status).phase, 'done', status)
    assert.doesNotMatch(actionStatus(status).label, /^Executed/, status)
  }
  assert.equal(actionStatus('executed').phase, 'done')
  assert.match(actionStatus('shadowed').label, /not executed/)
  assert.equal(isPendingDecision({ status: 'escalated' }), true)
  assert.equal(isPendingDecision({ status: 'shadowed' }), false)
})

test('scope filters and simulation flags', () => {
  const s = snapshot()
  assert.equal(inScope(true, 'all'), true)
  assert.equal(inScope(true, 'real'), false)
  assert.equal(inScope(false, 'simulated'), false)
  const sim = reportSimulation(s)
  assert.equal(sim.get('SNK-3'), true, 'from the incident it currently belongs to')
  assert.equal(sim.get('SNK-1'), false)
  assert.equal(sim.get('SNK-9'), true, 'unconsolidated: from the provenance label')
  assert.equal(incidentOfReport(s).get('SNK-3'), 'INC-0002')
})

test('incidents sort by priority, then recent activity', () => {
  const sorted = buildIncidents(snapshot()).sort(compareIncidents)
  assert.deepEqual(sorted.map((i) => i.id), ['INC-0002', 'INC-0001'])
})

test('the timeline covers every source for the incident and nothing else, newest first', () => {
  const [one] = buildIncidents(snapshot())
  const timeline = buildTimeline(one, snapshot().events)
  const kinds = new Set(timeline.map((e) => e.kind))
  for (const kind of ['report', 'membership', 'event', 'action', 'order', 'field_log', 'message']) assert.ok(kinds.has(kind), kind)
  assert.ok(timeline.every((e, i) => i === 0 || timeline[i - 1].at >= e.at), 'newest first')
  assert.ok(!timeline.some((e) => e.kind === 'event' && e.title.includes('SNK-77')))
  assert.equal(timeline.filter((e) => e.kind === 'event').length, 1, 'events of other reports are excluded')
  const escalated = timeline.find((e) => e.kind === 'action')
  assert.match(escalated.title, /Escalated to a person/)
})

test('agent summaries, freshness and district risk', () => {
  const now = Date.parse(at(10))
  const s = { ...snapshot(), agents: [
    { agent: 'NIRIKSHA', native_name: 'n', enabled: true, last_heartbeat_at: at(9.75), last_worker: 'w' },
    { agent: 'TATPAR', native_name: 't', enabled: true, last_heartbeat_at: at(-60), last_worker: 'w' },
  ], tasks: [{ id: 1, agent: 'RAKSHA', event_id: 1, status: 'dead', attempt: 5, max_attempts: 5, last_error: 'x', simulation_run_id: null, created_at: at(0), updated_at: at(0) }] }
  const agents = summariseAgents(s, now)
  assert.deepEqual(agents.map((a) => a.agent), ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH'])
  assert.deepEqual(agents.map((a) => a.heartbeat), ['live', 'stale', 'never', 'never'])
  assert.equal(agents[2].dead, 1)
  assert.equal(agents[2].pendingDecisions, 1)
  assert.equal(freshness(null, now), 'loading')
  assert.equal(freshness(now - 10_000, now), 'fresh')
  assert.equal(freshness(now - 120_000, now), 'stale')
  const risks = latestRiskByDistrict([
    { id: 'r1', district: 'Udupi', level: 'low', score: 10, assessed_at: at(0) },
    { id: 'r2', district: 'Udupi', level: 'high', score: 70, assessed_at: at(5) },
    { id: 'r3', district: 'Kundapura', level: 'moderate', score: 40, assessed_at: at(1) },
  ])
  assert.deepEqual(risks.map((r) => r.id), ['r2', 'r3'])
})

test('the recorded assessment is the newest incident.assessed event per report', () => {
  const rows = latestAssessments([
    { aggregate_id: 'SNK-1', payload: { reportId: 'SNK-1', priority: 'critical', score: 80, confidence: 0.9, algorithmVersion: 'medha-rules-v1' }, created_at: at(5) },
    { aggregate_id: 'SNK-1', payload: { reportId: 'SNK-1', priority: 'high', score: 60, confidence: 0.7, algorithmVersion: 'medha-rules-v1' }, created_at: at(1) },
    { aggregate_id: 'SNK-2', payload: { priority: 'low', score: 10, confidence: 0.5 }, created_at: at(2) },
  ])
  assert.deepEqual(rows.map((r) => [r.report_id, r.suggested_priority, r.score, r.confidence, r.algorithm_version, r.assessed_at]), [
    ['SNK-1', 'critical', 80, 0.9, 'medha-rules-v1', at(5)],
    ['SNK-2', 'low', 10, 0.5, 'unknown', at(2)],
  ])
})

test('the chamber reports a stopped worker honestly and moves nothing without a record', () => {
  const now = Date.parse(at(30))
  const base = snapshot()
  const s = {
    ...base,
    agents: ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH'].map((agent) => ({ agent, native_name: agent, enabled: true, last_heartbeat_at: at(-600), last_worker: 'w' })),
    tasks: [
      { id: 1, agent: 'TATPAR', event_id: 1, status: 'pending', attempt: 0, max_attempts: 5, last_error: null, simulation_run_id: null, created_at: at(0), updated_at: at(0) },
    ],
    actions: base.actions.map((a) => ({ ...a, created_at: at(0) })),
  }
  const stopped = chamberState(s, now)
  assert.equal(stopped.workerRunning, false)
  for (const a of stopped.agents) {
    assert.equal(a.state, 'offline', a.agent + ' is not processing while the worker is stopped')
    assert.equal(a.traffic.length, 0, a.agent + ': nothing recorded in the window, nothing moves')
  }
  const tatpar = stopped.agents.find((a) => a.agent === 'TATPAR')
  assert.equal(tatpar.pending, 1)
  assert.match(tatpar.currentTask, /waiting until the system reconnects/)
  assert.doesNotMatch(tatpar.currentTask, /Working on/)
  const raksha = stopped.agents.find((a) => a.agent === 'RAKSHA')
  assert.deepEqual(raksha.gates.map((g) => g.id), ['a1'], 'escalations are gates; shadowed proposals are not')
  assert.equal(stopped.totals.gates, 2, 'RAKSHA escalation and the simulated NIRIKSHA approval')

  // Live worker, recent records: these and only these travel.
  const liveSnap = {
    ...s,
    agents: s.agents.map((a) => ({ ...a, last_heartbeat_at: at(29.75) })),
    tasks: [
      { id: 2, agent: 'TATPAR', event_id: 1, status: 'running', attempt: 1, max_attempts: 5, last_error: null, simulation_run_id: null, created_at: at(28), updated_at: at(29) },
      { id: 3, agent: 'SANDESH', event_id: 1, status: 'succeeded', attempt: 1, max_attempts: 5, last_error: null, simulation_run_id: 'run-1', created_at: at(1), updated_at: at(2) },
    ],
  }
  const live = chamberState(liveSnap, now)
  const byAgent = Object.fromEntries(live.agents.map((a) => [a.agent, a]))
  assert.equal(live.workerRunning, true)
  assert.equal(byAgent.TATPAR.state, 'working')
  assert.match(byAgent.TATPAR.currentTask, /^Working on: .* · SNK-1$/)
  assert.deepEqual(byAgent.TATPAR.traffic.map((t) => [t.direction, t.status]), [['in', 'running']])
  assert.equal(byAgent.SANDESH.traffic.length, 0, 'work older than the window is not animated')
  assert.equal(byAgent.NIRIKSHA.state, 'idle')
  assert.equal(chamberState(liveSnap, now, 'simulated').agents.find((a) => a.agent === 'TATPAR').state, 'idle', 'scope applies to tasks')

  // A disabled agent says so even when the worker runs.
  const disabled = chamberState({ ...liveSnap, agents: liveSnap.agents.map((a) => a.agent === 'RAKSHA' ? { ...a, enabled: false } : a) }, now)
  assert.equal(disabled.agents.find((a) => a.agent === 'RAKSHA').state, 'disabled')
})

test('dispatch proposals state distance and range plainly, never guessing', async () => {
  const { dispatchRange } = await import('../src/features/ops/model.ts')
  const action = (args, guard) => ({ action_type: 'raksha.dispatch_unit', args, guard_results: guard ? [guard] : [] })
  assert.deepEqual(dispatchRange(action({ unitId: 'U1', proposedDistanceKm: 12.4 }, { guard: 'within_range', result: 'pass', detail: { distanceKm: 12.4, maximumKm: 80 } })),
    { kind: 'in_range', km: 12.4, limitKm: 80 })
  assert.deepEqual(dispatchRange(action({ unitId: 'U1' }, { guard: 'within_range', result: 'fail', detail: { distanceKm: 104.9, maximumKm: 80 } })),
    { kind: 'out_of_range', km: 104.9, limitKm: 80 })
  assert.deepEqual(dispatchRange(action({ unitId: 'U1', proposedDistanceKm: null }, { guard: 'within_range', result: 'uncertain', detail: { distanceKm: null, maximumKm: 80 } })),
    { kind: 'unknown', limitKm: 80 })
  assert.deepEqual(dispatchRange(action({ unitId: null })), { kind: 'no_unit' })
  assert.equal(dispatchRange({ action_type: 'tatpar.verify_incident', args: {}, guard_results: [] }), null)
})

test('held decisions age from fresh to waiting to overdue', async () => {
  const { decisionSla } = await import('../src/features/ops/model.ts')
  const now = Date.parse('2026-12-19T12:00:00Z')
  assert.deepEqual(decisionSla('2026-12-19T11:55:00Z', now), { minutes: 5, state: 'fresh' })
  assert.deepEqual(decisionSla('2026-12-19T11:40:00Z', now), { minutes: 20, state: 'waiting' })
  assert.deepEqual(decisionSla('2026-12-19T07:00:00Z', now), { minutes: 300, state: 'overdue' })
})

test('the server health verdict overrides a fresh-looking heartbeat', () => {
  const now = Date.parse(at(10))
  const s = { ...snapshot(), agents: [{ agent: 'NIRIKSHA', native_name: 'n', enabled: true, last_heartbeat_at: at(9.9), last_worker: 'w' }],
    health: { agents: [{ agent: 'NIRIKSHA', state: 'dead' }] } }
  assert.equal(summariseAgents(s, now)[0].heartbeat, 'stale', 'the client clock never upgrades a dead worker')
  assert.equal(summariseAgents({ ...s, health: null }, now)[0].heartbeat, 'live', 'without a verdict the same 90 s TTL applies')
})

test('possible duplicates are counted once per report, in open incidents of the chosen dataset', () => {
  const c = (report_id, decision = 'pending') => ({ report_id, decision })
  const incidents = [
    { open: true, simulated: false, candidates: [c('A'), c('B'), c('C', 'rejected')] },
    { open: true, simulated: false, candidates: [c('A')] },
    { open: false, simulated: false, candidates: [c('D')] },
    { open: true, simulated: true, candidates: [c('E')] },
  ]
  assert.deepEqual(reportsToMatch(incidents, 'real'), ['A', 'B'])
  assert.deepEqual(reportsToMatch(incidents, 'simulated'), ['E'])
})

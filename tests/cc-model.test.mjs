// Command Centre view model: the register, lifecycle, resources and agent ledger are read from
// stored records only. A stage that did not happen is "not yet", an approval that the final
// check refused is never shown as done, and unreported figures stay null rather than zero.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildIncidents, EMPTY_SNAPSHOT } from '../src/features/ops/model.ts'
import { agentLedger, formatCoord, lifecycle, niceScale, registerRow, resourceBoard, triageOrder, ungroupedRows } from '../src/features/ops/cc/model.ts'

const T0 = '2026-12-19T10:00:00.000Z'
const at = (m) => new Date(Date.parse(T0) + m * 60_000).toISOString()
const NOW = Date.parse(at(30))

const report = (id, extra = {}) => ({
  id, reportType: 'sos', category: 'flooding', urgency: 'high', status: 'submitted', createdAt: at(0), updatedAt: at(0),
  location: { label: 'x', locality: 'Brahmavar', taluk: 'Udupi', district: 'Udupi', latitude: 13.43, longitude: 74.74 },
  assistanceNeeds: ['rescue'], summary: `Summary ${id}`, details: null, assignedTo: null,
  provenance: { sourceMode: 'user_submission', sourceLabel: null, note: null }, originKind: 'user_submission', verificationStatus: 'unverified', ...extra,
})
const membership = (id, incident, reportId, role) => ({
  id, incident_id: incident, report_id: reportId, role, cause: 'new', previous_membership_id: null,
  linked_by_kind: 'agent', linked_by_label: 'NIRIKSHA agent', score: null, reasons: null, linked_at: at(id), ended_at: null, end_reason: null,
})
const action = (id, type, status, extra = {}) => ({
  id, agent: type.split('.')[0].toUpperCase(), action_type: type, target_id: 'SNK-1', args: {}, rationale: 'r', simulated: false, simulation_run_id: null,
  correlation_id: null, resolved_mode: 'supervised', guard_results: [], status, result: null, error: null, executed_by_kind: null,
  decided_by: null, decided_at: null, decision_reason: null, created_at: at(5), ...extra,
})
const unit = (id, status, lat, lng, caps = ['boat']) => ({
  id, name: `Unit ${id}`, agency: 'KFES', call_sign: null, status, capabilities: caps, personnel_count: 4, assigned_incident_id: null,
  current_location: null, base_location: lat === null ? null : { latitude: lat, longitude: lng },
})

function snap(extra = {}) {
  return {
    ...EMPTY_SNAPSHOT,
    reports: [report('SNK-1', { reportedImpacts: { peopleAffected: null, reportedInjuries: null, vulnerablePeople: null, peopleTrapped: 3 } }), report('SNK-2', { createdAt: at(2) })],
    analyses: [],
    incidents: [{ id: 'INC-1', status: 'open', primary_membership_id: 1, simulation_run_id: null, priority_snapshot: 'critical', created_by_kind: 'agent', created_at: at(0) }],
    memberships: [membership(1, 'INC-1', 'SNK-1', 'primary'), membership(2, 'INC-1', 'SNK-2', 'linked')],
    orders: [], links: [], actions: [], messages: [], events: [], candidates: [],
    ...extra,
  }
}

test('register rows keep unreported figures null and put waiting decisions first', () => {
  const [incident] = buildIncidents(snap({ actions: [action('d1', 'raksha.dispatch_unit', 'awaiting_approval', { created_at: at(10) })] }))
  const row = registerRow(incident, null, null, NOW)
  assert.equal(row.reports, 2)
  assert.equal(row.trapped, 3, 'one report states 3 trapped')
  assert.equal(row.affected, null, 'nobody reported people affected: unknown, not zero')
  assert.deepEqual(row.coverage, { kind: 'decision', minutes: 20, action: 'raksha.dispatch_unit' })
  assert.equal(row.verified, false)

  // Two linked reports of the same 2 trapped people are one group of 2, not 4.
  const both = { reportedImpacts: { peopleAffected: null, reportedInjuries: null, vulnerablePeople: null, peopleTrapped: 2 } }
  const [dup] = buildIncidents(snap({ reports: [report('SNK-1', both), report('SNK-2', { ...both, createdAt: at(2) })] }))
  assert.equal(registerRow(dup, null, null, NOW).trapped, 2, 'duplicate reports are not added together')
  const [grew] = buildIncidents(snap({ reports: [report('SNK-1', both), report('SNK-2', { createdAt: at(2), reportedImpacts: { ...both.reportedImpacts, peopleTrapped: 8 } })] }))
  assert.equal(registerRow(grew, null, null, NOW).trapped, 8, 'the largest stated figure is shown')

  const calm = { ...row, id: 'B', coverage: { kind: 'covered', unit: 'x', stage: 'en route' }, priority: 'critical' }
  const uncovered = { ...row, id: 'C', coverage: { kind: 'uncovered' }, priority: 'high' }
  assert.deepEqual([calm, uncovered, row].sort(triageOrder).map((r) => r.id), ['INC-1', 'C', 'B'])
})

test('the lifecycle marks only what happened, and an approval refused at the final check is not done', () => {
  const [fresh] = buildIncidents(snap())
  const stages = lifecycle(fresh, [])
  assert.deepEqual(stages.map((s) => s.key), ['received', 'validated', 'prioritised', 'proposed', 'approved', 'dispatched', 'resolved'])
  assert.deepEqual(stages.map((s) => s.state), ['done', 'done', 'not_yet', 'not_yet', 'not_yet', 'not_yet', 'not_yet'])
  assert.equal(stages[0].at, at(0), 'received at the earliest report')
  assert.equal(stages[1].actor, 'NIRIKSHA agent', 'validated: NIRIKSHA placed the report in this incident')

  const backfilled = buildIncidents(snap({ memberships: [{ ...membership(1, 'INC-1', 'SNK-1', 'primary'), cause: 'phase2_backfill', linked_at: at(600) }] }))[0]
  assert.equal(lifecycle(backfilled, [])[1].at, null, 'a backfill time is not the time the report was validated')

  const waiting = lifecycle(buildIncidents(snap({ actions: [action('d1', 'raksha.dispatch_unit', 'awaiting_approval', { args: { unitId: 'U1' } })] }))[0], [unit('U1', 'available', 13.4, 74.7)])
  assert.equal(waiting.find((s) => s.key === 'proposed').detail, 'Unit U1')
  assert.equal(waiting.find((s) => s.key === 'approved').state, 'waiting')
  assert.equal(waiting.find((s) => s.key === 'dispatched').state, 'not_yet', 'a proposal is never shown as dispatched')

  const refused = lifecycle(buildIncidents(snap({ actions: [action('d1', 'raksha.dispatch_unit', 'failed', { decided_by: 'u-1', decided_at: at(12) })] }))[0], [], () => 'Prerana')
  const approved = refused.find((s) => s.key === 'approved')
  assert.equal(approved.state, 'refused')
  assert.equal(approved.actor, 'Prerana')

  const verified = buildIncidents(snap({
    reports: [report('SNK-1', { verificationStatus: 'verified' })],
    memberships: [membership(1, 'INC-1', 'SNK-1', 'primary')],
    analyses: [{ report_id: 'SNK-1', algorithm_version: 'v1', suggested_priority: 'critical', score: 82, confidence: 0.7, factors: {}, assessed_at: at(3) }],
    actions: [action('v1', 'tatpar.verify_incident', 'executed', { decided_by: 'u-1', decided_at: at(4) })],
  }))[0]
  const s = lifecycle(verified, [])
  assert.equal(s[2].state, 'done')
  assert.equal(s[2].detail, 'critical · score 82 · confirmed genuine by a person', 'without the history the decider stays unnamed')

  const unconfirmed = buildIncidents(snap({
    analyses: [{ report_id: 'SNK-1', algorithm_version: 'v1', suggested_priority: 'high', score: 50, confidence: 0.7, factors: {}, assessed_at: at(3) }],
    actions: [action('v1', 'tatpar.verify_incident', 'awaiting_approval')],
  }))[0]
  const u = lifecycle(unconfirmed, [])[2]
  assert.equal(u.state, 'waiting', 'assessed, but whether the report is genuine waits for a person')
  assert.equal(u.source.id, 'v1')
})

test('resources separate the proposed unit, alternatives, units held elsewhere and unavailable ones', () => {
  const units = [unit('U1', 'available', 13.43, 74.75), unit('U2', 'available', 13.5, 74.8), unit('U3', 'deployed', null), unit('U4', 'rest', 13.4, 74.7), unit('U5', 'available', null)]
  const proposal = action('d1', 'raksha.dispatch_unit', 'awaiting_approval', { args: { unitId: 'U1', alternatives: [{ id: 'U2' }], requiredCapabilities: ['boat', 'medic'] } })
  const incidents = buildIncidents(snap({ actions: [proposal] }))
  const rows = resourceBoard(units, incidents, incidents[0])
  const by = Object.fromEntries(rows.map((r) => [r.unit.id, r]))
  assert.equal(by.U1.state, 'proposed_here')
  assert.equal(by.U2.state, 'alternative_here')
  assert.equal(by.U3.state, 'assigned')
  assert.equal(by.U4.state, 'unavailable')
  assert.equal(by.U5.state, 'available')
  assert.equal(by.U5.km, null, 'no position, no distance')
  assert.ok(by.U1.km > 0 && by.U1.km < 2)
  assert.deepEqual(by.U1.matches, ['boat'])
  assert.deepEqual(rows.map((r) => r.unit.id).slice(0, 2), ['U1', 'U2'])

  const none = resourceBoard(units, incidents, null)
  assert.equal(none.find((r) => r.unit.id === 'U1').state, 'awaiting', 'held for a decision on another incident')
})

test('the agent ledger counts states per agent; coordinates and scale bars are formatted precisely', () => {
  const [incident] = buildIncidents(snap({ actions: [
    action('a', 'raksha.dispatch_unit', 'awaiting_approval'), action('b', 'raksha.dispatch_unit', 'failed', { created_at: at(1) }),
    action('c', 'raksha.dispatch_unit', 'rejected', { created_at: at(2) }), action('d', 'tatpar.assess_incident', 'executed'),
  ] }))
  const l = agentLedger(incident, 'RAKSHA')
  assert.deepEqual(l.actions.map((a) => a.id), ['a', 'c', 'b'])
  assert.deepEqual({ w: l.counts.waiting, r: l.counts.refused, x: l.counts.rejected, d: l.counts.done }, { w: 1, r: 1, x: 1, d: 0 })

  assert.equal(formatCoord(13.341867, 'lat'), '13°20.512′N')
  assert.equal(formatCoord(-74.5, 'lng'), '74°30.000′W')
  assert.deepEqual(niceScale(3400), { metres: 2000, label: '2 km' })
  assert.deepEqual(niceScale(740), { metres: 500, label: '500 m' })
})

test('reports not yet in an incident follow the dataset mode and carry their waiting decisions', () => {
  const loose = (id, dataset, createdAt) => ({ id, summary: id, category: 'flooding', urgency: 'high', status: 'submitted', verification: 'unverified',
    locality: null, district: null, createdAt, dataset, unverifiedIdentity: true })
  const reports = [loose('SNK-L', 'live', at(1)), loose('SNK-S', 'simulation', at(2)), loose('SNK-T', 'test_fixture', at(3))]
  const actions = [
    action('g1', 'niriksha.consolidate_report', 'awaiting_approval', { target_id: 'INC-X', args: { reportId: 'SNK-S' }, created_at: at(10) }),
    action('g2', 'niriksha.consolidate_report', 'executed', { target_id: 'SNK-L', created_at: at(10) }),
  ]
  assert.deepEqual(ungroupedRows(reports, actions, 'live', NOW).map((r) => r.report.id), ['SNK-L'])
  const replay = ungroupedRows(reports, actions, 'replay', NOW)
  assert.deepEqual(replay.map((r) => r.report.id), ['SNK-S'])
  assert.deepEqual(replay[0].decisions.map((a) => a.id), ['g1'], 'found through args.reportId, not only the target')
  assert.equal(replay[0].minutes, 20, 'waiting since the proposal')
  assert.equal(ungroupedRows(reports, actions, 'live', NOW)[0].decisions.length, 0, 'a decided action is not waiting')
  assert.equal(ungroupedRows(reports, actions, 'qa', NOW).length, 3, 'QA shows every dataset')
  assert.deepEqual(ungroupedRows(null, null, 'live', NOW), [])
})

test('prioritised takes the first assessment that took effect, not a later reassessment', () => {
  const inc = buildIncidents(snap({
    analyses: [{ report_id: 'SNK-1', algorithm_version: 'v1', suggested_priority: 'critical', score: 80, confidence: 0.9, factors: {}, assessed_at: at(25) }],
    actions: [
      action('a2', 'tatpar.assess_incident', 'executed', { created_at: at(25) }),
      action('a1', 'tatpar.assess_incident', 'executed', { created_at: at(4) }),
    ],
  }))[0]
  const stage = lifecycle(inc, [])[2]
  assert.equal(stage.at, at(4))
  assert.equal(stage.source.id, 'a1')
})

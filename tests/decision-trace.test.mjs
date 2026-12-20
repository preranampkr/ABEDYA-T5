// Decision trace: each proposal is linked to the event its agent heard, its checks, its policy and who
// decided; the summary counts what judges and operators ask about, including consequential actions
// carried out without a person (expected 0).
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDecisionTrace } from '../src/features/ops/trace.ts'

const t0 = Date.parse('2026-12-20T14:38:00Z')
const at = (s) => new Date(t0 + s * 1000).toISOString()
const action = (o) => ({ id: o.id, agent: o.agent, action_type: o.type, target_id: o.target ?? 'SNK-1', args: {}, rationale: o.why ?? null, simulated: false, simulation_run_id: null,
  correlation_id: null, resolved_mode: o.mode ?? 'supervised', guard_results: o.guards ?? [{ guard: 'report_exists', result: 'pass' }], status: o.status, result: null,
  error: o.error ?? null, executed_by_kind: o.by ?? null, decided_by: o.decidedBy ?? null, decided_at: o.decidedAt ?? null, decision_reason: o.reason ?? null, created_at: at(o.s) })
const event = (type, s, id = 'SNK-1') => ({ id: s, event_type: type, aggregate_id: id, correlation_id: null, simulation_run_id: null, created_at: at(s) })

const actions = [
  action({ id: 'a1', agent: 'NIRIKSHA', type: 'niriksha.consolidate_report', s: 3, status: 'failed', decidedBy: 'u1', decidedAt: at(240), error: { code: 'stale_consolidation', message: 'The match changed since it was planned; re-plan.' } }),
  action({ id: 'a2', agent: 'NIRIKSHA', type: 'niriksha.consolidate_report', s: 242, status: 'executed', decidedBy: 'u1', decidedAt: at(300), reason: 'Same road' }),
  action({ id: 'a3', agent: 'TATPAR', type: 'tatpar.assess_incident', s: 305, mode: 'automatic', status: 'executed', guards: [{ guard: 'incident_open', result: 'pass' }, { guard: 'score_valid', result: 'pass' }] }),
  action({ id: 'a4', agent: 'RAKSHA', type: 'raksha.dispatch_unit', s: 320, status: 'awaiting_approval', guards: [{ guard: 'unit_available', result: 'pass' }, { guard: 'incident_verified', result: 'pass' }] }),
  action({ id: 'a5', agent: 'SANDESH', type: 'sandesh.public_alert', s: 330, mode: 'escalation', status: 'escalated', guards: [{ guard: 'risk_level_meets_threshold', result: 'fail' }] }),
  action({ id: 'other', agent: 'RAKSHA', type: 'raksha.dispatch_unit', target: 'SNK-99', s: 10, status: 'executed', mode: 'automatic' }),
]
const events = [event('incident.reported', 1), event('incident.reported', 241), event('incident.consolidated', 301), event('incident.verified', 310), event('incident.assessed', 306), event('incident.reported', 5, 'SNK-99')]
const names = (a) => (a.decided_by === 'u1' ? 'Prerana' : null)

test('steps are in order, linked to the event each agent heard, with plain outcomes', () => {
  const { steps } = buildDecisionTrace(actions, events, new Set(['SNK-1']), names)
  assert.deepEqual(steps.map((s) => s.id), ['a1', 'a2', 'a3', 'a4', 'a5'], 'only this incident, oldest first')
  assert.equal(steps[0].heard.type, 'incident.reported')
  assert.equal(steps[1].heard.at, at(241), 'the re-plan heard the re-emitted report event')
  assert.equal(steps[2].heard.type, 'incident.consolidated', 'TATPAR heard the grouping')
  assert.equal(steps[3].heard.type, 'incident.verified', 'RAKSHA heard the verification')
  assert.equal(steps[0].outcome.state, 'refused')
  assert.match(steps[0].outcome.label, /re-check: the picture changed after Prerana approved; re-planned/)
  assert.equal(steps[1].outcome.label, 'Approved by Prerana, then carried out')
  assert.equal(steps[2].outcome.label, 'Carried out automatically within policy')
  assert.equal(steps[3].policy.label, 'Supervised: a person approves')
  assert.match(steps[4].outcome.label, /safety check did not pass, so it was stopped and handed to a person/)
})

test('the summary answers the safety questions', () => {
  const { summary } = buildDecisionTrace(actions, events, new Set(['SNK-1']), names)
  assert.deepEqual(summary, { proposals: 5, checks: 7, checksFailed: 1, decidedByPeople: 2, automatic: 1, waiting: 2, refused: 1, consequentialWithoutPerson: 0, agents: ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH'] })
  const unsafe = buildDecisionTrace(actions, events, new Set(['SNK-99']))
  assert.equal(unsafe.summary.consequentialWithoutPerson, 1, 'an automatic dispatch would be counted, never hidden')
})

test('an incident nobody has acted on gives an empty trace', () => {
  const { steps, summary } = buildDecisionTrace(actions, events, new Set(['SNK-404']))
  assert.deepEqual(steps, [])
  assert.equal(summary.proposals, 0)
})

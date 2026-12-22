// Earned autonomy: advice from how often people agreed with each kind of agent proposal.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTONOMY_RULES, earnedAutonomy } from '../src/features/ops/model.ts'

const policy = (action_type, mode_real, consequential = false) => ({ action_type, agent: action_type.split('.')[0].toUpperCase(), description: '', mode_real, mode_simulated: mode_real, consequential, approver_role: 'helper' })
let n = 0
const decisions = (action_type, status, count, extra = {}) => Array.from({ length: count }, () => ({ action_type, status, simulation_run_id: null, target_id: `SNK-${++n}`, decided_at: '2026-12-22T10:00:00Z', ...extra }))
const one = (records, type) => records.find((r) => r.actionType === type)

test('a strong record suggests one step up, never more, and only after enough decisions', () => {
  const policies = [policy('raksha.reinforce', 'escalation'), policy('tatpar.review_incident_priority', 'escalation')]
  const r = earnedAutonomy([...decisions('raksha.reinforce', 'executed', 20), ...decisions('tatpar.review_incident_priority', 'executed', 19)], [], policies)
  assert.deepEqual([one(r, 'raksha.reinforce').advice, one(r, 'raksha.reinforce').suggestedMode], ['earned', 'supervised'])
  assert.equal(one(r, 'tatpar.review_incident_priority').advice, 'too_few', '19 decisions are not enough')
  assert.match(one(r, 'tatpar.review_incident_priority').explanation, /19 of the 20 decisions/)
})

test('consequential actions are never suggested for more independence, however good the record', () => {
  const r = earnedAutonomy(decisions('raksha.dispatch_unit', 'executed', 50), [], [policy('raksha.dispatch_unit', 'supervised', true)])
  const d = one(r, 'raksha.dispatch_unit')
  assert.equal(d.advice, 'by_design')
  assert.equal(d.suggestedMode, null)
  assert.equal(d.agreement, 1)
})

test('a poor record suggests a stricter mode: autonomy can be lost', () => {
  const r = earnedAutonomy([...decisions('sandesh.citizen_update', 'executed', 9), ...decisions('sandesh.citizen_update', 'rejected', 4)], [], [policy('sandesh.citizen_update', 'automatic')])
  const c = one(r, 'sandesh.citizen_update')
  assert.deepEqual([c.advice, c.suggestedMode, c.decisions, c.rejected], ['lost', 'supervised', 13, 4])
})

test('approved-then-refused counts as agreement; cancelled and staging test records do not count', () => {
  const reports = [{ id: 'SNK-T1', summary: '[STAGING TEST] SENA validation r1' }]
  const r = earnedAutonomy([
    ...decisions('niriksha.consolidate_report', 'failed', 2),
    ...decisions('niriksha.consolidate_report', 'cancelled', 5),
    ...decisions('niriksha.consolidate_report', 'rejected', 3, { target_id: 'SNK-T1' }),
    ...decisions('niriksha.consolidate_report', 'executed', 1, { simulation_run_id: 'run-1' }),
  ], reports, [policy('niriksha.consolidate_report', 'automatic')])
  const c = one(r, 'niriksha.consolidate_report')
  assert.deepEqual([c.approved, c.refusedAtFinalCheck, c.rejected, c.decisions], [3, 2, 0, 3], 'drills count, test fixtures and cancellations do not')
})

test('the highest mode is not exceeded, and the thresholds are the documented ones', () => {
  const r = earnedAutonomy(decisions('tatpar.assess_incident', 'executed', 30), [], [policy('tatpar.assess_incident', 'automatic')])
  assert.deepEqual([one(r, 'tatpar.assess_incident').advice, one(r, 'tatpar.assess_incident').suggestedMode], ['keep', null])
  assert.deepEqual({ ...AUTONOMY_RULES }, { minToEarn: 20, earnAt: 0.95, minToLose: 10, loseBelow: 0.8 })
})

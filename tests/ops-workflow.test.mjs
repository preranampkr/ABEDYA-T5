// The incident workflow strip (src/features/ops/model.ts workflowStages): every state comes
// from stored records; "waiting" only where a person must act; contradictions need attention.
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasContradictingReview, workflowStages } from '../src/features/ops/model.ts'

const report = (over = {}) => ({ id: 'SNK-1', createdAt: '2026-12-20T01:00:00Z', verificationStatus: 'unverified', analysis: null, ...over })
const incident = (over = {}) => ({
  id: 'INC-1', status: 'open', simulated: false, orders: [], candidates: [], actions: [],
  history: [{ report_id: 'SNK-1', cause: 'new' }],
  primary: { report: report() }, members: [{ report: report() }], ...over,
})
const decision = (title, outcome, approval = null) => ({ at: '2026-12-20T02:00:00Z', kind: 'decision', ref: 'SNK-1', actor: 'X', title, detail: null, outcome, approval })
const stateOf = (stages, key) => stages.find((s) => s.key === key).state

test('a fresh report: reported and grouped, nothing invented for later stages', () => {
  const s = workflowStages(incident(), { incidentId: 'INC-1', items: [], picture: null })
  assert.deepEqual(s.map((x) => x.key), ['reported', 'grouped', 'compared', 'assessed', 'verified', 'recommended', 'dispatched', 'responder', 'notified', 'resolved'])
  assert.equal(stateOf(s, 'reported'), 'done')
  assert.equal(stateOf(s, 'grouped'), 'done')
  assert.equal(stateOf(s, 'compared'), 'not_yet')
  assert.equal(stateOf(s, 'assessed'), 'not_yet')
  assert.equal(stateOf(s, 'verified'), 'waiting', 'a person must verify')
  for (const k of ['recommended', 'dispatched', 'responder', 'notified', 'resolved']) assert.equal(stateOf(s, k), 'not_yet', k)
})

test('proposals waiting for a person show as waiting; a contradiction needs attention', () => {
  const history = {
    incidentId: 'INC-1', items: [decision('tatpar.assess_incident', 'awaiting_approval'), decision('raksha.dispatch_unit', 'awaiting_approval')],
    picture: { conflicts: [], pendingReviews: [{ candidateId: 1, reportId: 'SNK-2', contradicts: true, conflicts: [] }] },
  }
  const s = workflowStages(incident(), history)
  assert.equal(stateOf(s, 'assessed'), 'waiting')
  assert.equal(stateOf(s, 'recommended'), 'waiting')
  assert.equal(stateOf(s, 'dispatched'), 'waiting')
  assert.equal(stateOf(s, 'compared'), 'attention')
  assert.match(s.find((x) => x.key === 'compared').detail, /contradicting report waits for review/)
  assert.equal(hasContradictingReview([{ decision: 'pending', reasons: ['0.1 km apart', 'conflicting details, kept for review: A says 0'] }]), true)
  assert.equal(hasContradictingReview([{ decision: 'pending', reasons: ['0.1 km apart'] }]), false)
  assert.equal(hasContradictingReview([{ decision: 'rejected', reasons: ['conflicting details, kept for review: x'] }]), false)
})

test('a completed incident: every stage done, with who approved the dispatch and what the citizen saw', () => {
  const verified = report({ verificationStatus: 'verified', analysis: { priority: 'critical', score: 20 } })
  const inc = incident({
    status: 'resolved', primary: { report: verified, analysis: { suggested_priority: 'critical', score: 20 } }, members: [{ report: verified }],
    orders: [{ unit_name: 'SDRF Boat 2', assigned_by: 'Duty Officer' }],
  })
  const history = {
    incidentId: 'INC-1', picture: { conflicts: [], pendingReviews: [] },
    items: [
      decision('tatpar.assess_incident', 'executed', 'executed by Duty Officer'),
      decision('raksha.dispatch_unit', 'executed', 'executed by Duty Officer'),
      { at: '2026-12-20T03:00:00Z', kind: 'field', title: 'Field: rescued (3 rescued)', outcome: null },
      { at: '2026-12-20T03:01:00Z', kind: 'notification', title: 'Citizen notified: Response completed', outcome: 'shown in the app · read' },
      { at: '2026-12-20T03:02:00Z', kind: 'notification', title: 'Citizen notified: Team on the way', outcome: 'shown in the app · not read yet' },
    ],
  }
  const s = workflowStages(inc, history)
  for (const x of s) assert.equal(x.state, 'done', `${x.key}: ${x.detail}`)
  assert.match(s.find((x) => x.key === 'dispatched').detail, /SDRF Boat 2 · executed by Duty Officer/)
  assert.equal(s.find((x) => x.key === 'notified').detail, '2 notifications · 1 read')
  assert.equal(s.find((x) => x.key === 'assessed').detail, 'critical · score 20 (recorded)')
})

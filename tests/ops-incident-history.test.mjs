// Command Centre incident history (20261231000100) and the merged timeline: every decision
// with who made it and why, failures, status changes, claims, field reports, citizen
// notifications with read state, and NIRIKSHA's picture; staff only, no contact details.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { buildTimeline, mergeTimeline, messageDelivery } from '../src/features/ops/model.ts'

let t
let admin
let helper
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
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer Meera' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ anonymous: true })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('the history shows who decided what, failures, the responder, notifications and the picture', async () => {
  const sent = await ok(citizen, 'ops_submit_report', {
    p_idempotency_key: 'history-report-0001', p_simulation_run_id: null,
    p_report: {
      reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'],
      summary: 'Water rising inside the house', details: 'Two people upstairs.',
      location: { label: 'Mill road', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069 },
      reportedImpacts: { peopleTrapped: 2 },
      reporter: { name: 'Reporter', phone: '+919812345678', contactPreference: 'phone' },
    },
  })
  const report = sent.reportId
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [report])
  const incident = r.incidentId
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'history-worker', log: () => {} })

  // A person approves RAKSHA's dispatch but swaps in a unit from another dataset: it fails, visibly.
  const [proposal] = await t.query(`select id from public.agent_actions where target_id = $1 and action_type = 'raksha.dispatch_unit'`, [report])
  const testUnit = await t.createUnit({ id: 'UNIT-STGTEST-history-1', name: '[STG] Test boat' })
  await ok(admin, 'ops_decide_action', { p_idempotency_key: 'history-decide-1', p_action_id: proposal.id, p_decision: 'approve', p_reason: 'Use the nearer boat', p_dataset_mode: 'live_demo', p_args_patch: { unitId: testUnit } })

  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: 'history-dispatch-1', p_incident_id: report, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: 'live_demo' })
  assert.equal(d.ok, true, JSON.stringify(d))
  assert.equal((await ok(helper, 'companion_claim_incident', { p_idempotency_key: 'history-claim-1', p_report_id: report, p_dataset_mode: 'live_demo' })).ok, true)
  const blocked = await ok(helper, 'ops_field_update', { p_idempotency_key: 'history-field-1', p_incident_id: report, p_expected_order_id: d.order.id, p_status: 'blocked', p_note: 'Road under water', p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo' })
  assert.equal(blocked.ok, true, JSON.stringify(blocked))
  const inbox = await ok(citizen, 'companion_my_notifications', { p_limit: 50 })
  await ok(citizen, 'companion_mark_notifications_read', { p_ids: `{${inbox.items.at(-1).id}}` })

  const h = await ok(helper, 'ops_incident_history', { p_incident: incident })
  const kinds = new Set(h.items.map((i) => i.kind))
  for (const kind of ['decision', 'status', 'claim', 'field', 'notification', 'picture']) assert.ok(kinds.has(kind), `has ${kind}`)

  const failed = h.items.find((i) => i.kind === 'decision' && i.title === 'raksha.dispatch_unit')
  assert.equal(failed.outcome, 'failed')
  assert.match(failed.approval, /by Duty Officer Meera/, 'who decided')
  assert.equal(failed.reason, 'Use the nearer boat')
  assert.match(failed.failure, /cannot serve a live incident/, 'why it failed')

  const verifyCancelled = h.items.find((i) => i.kind === 'decision' && i.title === 'tatpar.verify_incident')
  if (verifyCancelled) assert.equal(verifyCancelled.outcome, 'cancelled')
  assert.ok(h.items.some((i) => i.kind === 'claim' && i.actor === 'Responder Kiran'))
  assert.ok(h.items.some((i) => i.kind === 'field' && i.title === 'Field: blocked' && i.detail === 'Road under water'))
  const notes = h.items.filter((i) => i.kind === 'notification')
  assert.ok(notes.some((i) => i.outcome === 'shown in the app · read'))
  assert.ok(notes.some((i) => i.outcome === 'shown in the app · not read yet'))
  assert.ok(h.items.some((i) => i.kind === 'status' && /under_review/.test(i.title)))
  assert.equal(h.picture.incidentId, incident)
  assert.ok(h.picture.versions >= 2)
  assert.ok(!JSON.stringify(h).includes('9812345678'), 'no reporter phone number')
  for (let i = 1; i < h.items.length; i++) assert.ok(h.items[i - 1].at >= h.items[i].at, 'newest first')

  assert.ok((await t.rpc(citizen, 'ops_incident_history', { p_incident: incident })).error, 'citizens are refused')
  assert.ok((await t.rpc(null, 'ops_incident_history', { p_incident: incident }, 'anon')).error, 'no access without a session')
})

test('the merged timeline keeps local records, replaces plain action entries and sorts newest first', () => {
  const incident = {
    id: 'INC-1', simulated: false, history: [], orders: [], messages: [],
    members: [{ report: { id: 'SNK-1', createdAt: '2026-12-20T01:00:00Z', summary: 'Water rising' } }],
    actions: [{ id: 'a1', agent: 'RAKSHA', action_type: 'raksha.dispatch_unit', status: 'executed', created_at: '2026-12-20T02:00:00Z', decided_at: null, decision_reason: null, rationale: 'x', executed_by_kind: 'human', simulated: false }],
  }
  const local = buildTimeline(incident, [])
  assert.ok(local.some((e) => e.kind === 'action'))
  const merged = mergeTimeline(local, {
    incidentId: 'INC-1', picture: null,
    items: [{ at: '2026-12-20T02:00:00Z', kind: 'decision', ref: 'SNK-1', actor: 'RAKSHA', title: 'raksha.dispatch_unit', detail: 'x', outcome: 'executed', approval: 'executed by Meera', failure: null }],
  }, false)
  assert.ok(!merged.some((e) => e.kind === 'action'), 'server decisions replace plain action entries')
  assert.deepEqual(merged.map((e) => e.kind), ['decision', 'report'])
  assert.equal(merged[0].approval, 'executed by Meera')
  assert.equal(merged[0].tone, 'good')
  assert.equal(mergeTimeline(local, null, false), local, 'without the server history the local timeline is shown')
})

test('staff see which SANDESH messages reached a citizen app, without their text; the wording never overclaims', async () => {
  const owner = await t.createUser({ anonymous: true })
  const sent = await ok(owner, 'ops_submit_report', { p_idempotency_key: 'history-msg-0001', p_simulation_run_id: null, p_report: {
    reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary: 'Water in the kitchen', details: 'One person.',
    location: { label: 'x', locality: 'Saligrama', taluk: 'Udupi', district: 'Udupi', latitude: 13.69, longitude: 74.70 },
    reporter: { name: 'R', phone: '+919800000001', contactPreference: 'phone' } } })
  const [{ id }] = await t.query(`insert into public.sandesh_messages (audience, report_id, body, fact_refs, composed_by, logical_key)
    values ('citizen', $1, 'Help is on the way.', '["1"]', 'template', 'sandesh.dispatch:DSP-X:' || $1) returning id`, [sent.reportId])
  const shown = await ok(helper, 'ops_notified_messages', {})
  const entry = shown.find((x) => x.messageId === id)
  assert.ok(entry, 'listed')
  assert.equal(entry.read, false)
  assert.ok(!JSON.stringify(shown).includes('Help is on the way'), 'no text')
  assert.ok((await t.rpc(owner, 'ops_notified_messages', {})).error, 'citizens are refused')

  assert.equal(messageDelivery({ id, audience: 'citizen', simulation_run_id: null }, shown).label, "In the citizen's app · not read yet")
  assert.equal(messageDelivery({ id: 'other', audience: 'citizen', simulation_run_id: null }, shown).label, "Recorded · not in a citizen's app (sent before in-app notifications, or no account)")
  assert.equal(messageDelivery({ id, audience: 'public', simulation_run_id: null }, shown).label, 'Public advisory · recorded, not delivered')
  assert.equal(messageDelivery({ id, audience: 'citizen', simulation_run_id: 'run' }, shown).label, 'Simulated · not shown to anyone')
  assert.equal(messageDelivery({ id, audience: 'citizen', simulation_run_id: null }, null).label, 'Recorded · delivery status unavailable')
})

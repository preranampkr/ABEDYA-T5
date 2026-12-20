// The whole ABHEDYA workflow in one run, with the real worker, real approvals and every
// migration: citizen report -> NIRIKSHA -> TATPAR -> RAKSHA -> human approval -> responder
// claim and field updates -> field-aware TATPAR -> SANDESH (approved) -> citizen notifications,
// with the incident picture and the Command Centre figures consistent at the end.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper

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
const worker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'e2e-worker', log: () => {} })
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const waiting = (target) => t.query(
  `select id, agent, action_type, args, rationale from public.agent_actions where target_id = $1 and status in ('awaiting_approval', 'escalated') order by created_at`, [target])
let n = 0
async function approve(action, reason = 'Approved by the duty officer') {
  const r = await ok(admin, 'ops_decide_action', {
    p_idempotency_key: `e2e-decision-${++n}`, p_action_id: action.id, p_decision: 'approve', p_reason: reason,
    p_dataset_mode: 'live_demo', p_args_patch: null,
  })
  const [after] = await t.query('select status, error from public.agent_actions where id = $1', [action.id])
  assert.equal(after.status, 'executed', `${action.action_type}: ${JSON.stringify(after.error ?? r)}`)
}
async function approveAll(target, types) {
  for (const a of await waiting(target)) if (!types || types.includes(a.action_type)) await approve(a)
  await worker()
}
async function field(reportId, orderId, status, extra = {}) {
  const r = await ok(helper, 'ops_field_update', {
    p_idempotency_key: `e2e-field-${++n}`, p_incident_id: reportId, p_expected_order_id: orderId, p_status: status,
    p_note: null, p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...extra,
  })
  assert.equal(r.ok, true, `${status}: ${JSON.stringify(r)}`)
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('one citizen report runs through every agent, a person, a responder and back to the citizen', async () => {
  const unitsBefore = (await t.query(`select count(*)::int n from public.sena_response_units where status = 'available'`))[0].n
  const before = (await ok(admin, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents.open

  // 1. A citizen reports from an anonymous public session.
  const citizen = await t.createUser({ anonymous: true })
  const sent = await ok(citizen, 'ops_submit_report', {
    p_idempotency_key: 'e2e-report-0001', p_simulation_run_id: null,
    p_report: {
      reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue', 'evacuation'],
      summary: 'Water rising inside the house near Kota bridge', details: 'Three people on the first floor.',
      location: { label: 'Kota bridge', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069 },
      reportedImpacts: { peopleTrapped: 3, peopleAffected: 3 },
      reporter: { name: 'Reporter', phone: '+919876543210', contactPreference: 'phone' },
    },
  })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  const report = sent.reportId

  // 2. NIRIKSHA proposes grouping it into an incident; a person approves.
  await worker()
  assert.deepEqual((await waiting(report)).map((a) => a.action_type), ['niriksha.consolidate_report'])
  await approveAll(report)
  const [{ incident_id: incident }] = await t.query('select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [report])
  assert.ok(incident, 'incident created')

  // 3. TATPAR assesses (approved); the report is reviewed and verified by a person.
  await approveAll(report, ['tatpar.assess_incident'])
  const [assessed] = await t.query('select suggested_priority, score from public.medha_incident_analysis where report_id = $1', [report])
  assert.ok(assessed, 'TATPAR assessment stored')
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()

  // 4. RAKSHA proposes a live unit; a person approves the dispatch.
  const dispatch = (await waiting(report)).find((a) => a.action_type === 'raksha.dispatch_unit')
  assert.ok(dispatch, 'RAKSHA proposed a dispatch')
  assert.ok(!String(dispatch.args.unitId).startsWith('UNIT-STGTEST-'), 'a live unit for a live report')
  await approve(dispatch, 'Closest boat team')
  const [order] = await t.query(`select id, unit_id, status from public.sena_dispatch_orders where incident_id = $1`, [report])
  assert.equal(order.unit_id, dispatch.args.unitId)
  await worker()

  // 5. A responder claims it and reports from the field.
  assert.equal((await ok(helper, 'companion_claim_incident', { p_idempotency_key: 'e2e-claim-0001', p_report_id: report, p_dataset_mode: 'live_demo' })).ok, true)
  await field(report, order.id, 'en_route')
  await field(report, order.id, 'blocked', { p_note: 'Bridge road under water, taking the highway' })
  await worker()

  // 6. TATPAR proposes a reassessment from the field evidence; RAKSHA escalates the blocked team.
  const afterBlocked = await waiting(report)
  const reassess = afterBlocked.find((a) => a.action_type === 'tatpar.assess_incident' && a.args.fieldStatus === 'blocked')
  assert.ok(reassess, 'field-aware reassessment proposed')
  assert.match(reassess.rationale, /Response team blocked: Bridge road under water/)
  assert.ok(afterBlocked.some((a) => a.action_type === 'raksha.review_response'), 'RAKSHA review of the blocked team')
  await approve(reassess, 'The team cannot reach them')
  const [reassessed] = await t.query('select score, algorithm_version from public.medha_incident_analysis where report_id = $1', [report])
  assert.equal(reassessed.score, assessed.score + 3)
  assert.equal(reassessed.algorithm_version, 'medha-rules-v3')
  const review = (await waiting(report)).find((a) => a.action_type === 'raksha.review_response')
  await approve(review, 'Acknowledged; detour via the highway')
  // RAKSHA also recommended a replacement unit; the duty officer keeps the current team on its detour.
  const replacement = (await waiting(report)).find((a) => a.action_type === 'raksha.reassign_unit')
  assert.ok(replacement, 'RAKSHA recommended a replacement unit')
  await ok(admin, 'ops_decide_action', { p_idempotency_key: `e2e-decision-${++n}`, p_action_id: replacement.id, p_decision: 'reject', p_reason: 'Team is taking the highway detour', p_dataset_mode: 'live_demo', p_args_patch: null })
  assert.equal((await t.query('select status from public.sena_dispatch_orders where id = $1', [order.id]))[0].status, 'en_route', 'acknowledging changes no order')

  await field(report, order.id, 'on_scene')
  await field(report, order.id, 'rescued', { p_rescued_count: 3 })
  await worker()

  // 7. SANDESH's citizen updates wait for a person; approving them reaches the citizen in the app.
  const sandesh = (await waiting(report)).filter((a) => a.agent === 'SANDESH')
  assert.ok(sandesh.length >= 1, 'SANDESH drafted citizen updates')
  for (const a of sandesh) await approve(a)

  // 8. The citizen's notifications tell the real story, in order, with no responder notes.
  const inbox = await ok(citizen, 'companion_my_notifications', { p_limit: 50 })
  const kinds = inbox.items.map((x) => x.kind).reverse()
  for (const kind of ['report_received', 'under_review', 'team_assigned', 'team_on_the_way', 'responder_update', 'incident_resolved', 'team_message']) {
    assert.ok(kinds.includes(kind), `notification ${kind} (got ${kinds.join(', ')})`)
  }
  assert.ok(kinds.indexOf('report_received') < kinds.indexOf('team_assigned') && kinds.indexOf('team_assigned') < kinds.indexOf('incident_resolved'))
  assert.ok(!JSON.stringify(inbox).includes('Bridge road under water'), 'responder notes stay internal')
  assert.ok(inbox.items.every((x) => x.reportId === report))

  // 9. The Companion tracker, the Command Centre and NIRIKSHA's picture agree.
  const [mine] = (await ok(citizen, 'companion_my_reports', {})).filter((r) => r.id === report)
  assert.equal(mine.status, 'resolved')
  assert.equal(mine.response.field.rescuedCount, 3)
  assert.equal((await ok(admin, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents.open, before, 'resolved incident no longer counted open')
  assert.equal((await t.query(`select count(*)::int n from public.sena_response_units where status = 'available'`))[0].n, unitsBefore, 'the unit is free again')
  const [pic] = await t.query('select picture from public.niriksha_incident_pictures where incident_id = $1 order by id desc limit 1', [incident])
  assert.ok(pic, 'incident picture recorded')
  assert.equal(pic.picture.reports[0].reportId, report)
  assert.equal((await waiting(report)).length, 0, 'nothing left waiting')

  // 10. A judge can follow it all in the Command Centre's history: who decided what, and what the citizen saw.
  const h = await ok(admin, 'ops_incident_history', { p_incident: incident })
  const decided = (type) => h.items.filter((x) => x.kind === 'decision' && x.title === type)
  for (const type of ['niriksha.consolidate_report', 'tatpar.assess_incident', 'raksha.dispatch_unit', 'raksha.review_response']) {
    assert.ok(decided(type).some((x) => x.outcome === 'executed' && /by Duty Officer/.test(x.approval)), `${type} approved by a named person`)
  }
  assert.ok(decided('sandesh.citizen_update').every((x) => x.outcome === 'executed'))
  assert.ok(h.items.some((x) => x.kind === 'claim' && x.actor === 'Responder Kiran'))
  assert.ok(h.items.some((x) => x.kind === 'field' && /blocked/.test(x.title) && /Bridge road under water/.test(x.detail ?? '')), 'staff see the responder note')
  const shown = h.items.filter((x) => x.kind === 'notification')
  assert.ok(shown.length >= 7 && shown.every((x) => /shown in the app/.test(x.outcome)))
  assert.ok(h.picture && h.picture.reports[0].reportId === report, 'NIRIKSHA comparison recorded')
  for (let i = 1; i < h.items.length; i++) assert.ok(h.items[i - 1].at >= h.items[i].at, 'chronological')
  const audit = await t.query(`select distinct action from public.audit_records where entity_id in ($1, $2)`, [report, order.id])
  for (const action of ['report_created', 'report_claimed', 'sena_unit_dispatched', 'sena_dispatch_resolved']) {
    assert.ok(audit.some((a) => a.action === action), `audit ${action}`)
  }
})

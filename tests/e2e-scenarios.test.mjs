// The 11 end-to-end scenarios, through the real pipeline with every migration: citizen submission
// (ops_submit_report) -> real worker and agents -> named people approving or rejecting
// (ops_decide_action, match reviews) -> responder claims and field updates -> citizen inbox.
// Each scenario checks the dimensions that apply to it: database records, agent task and proposal
// states, audit and timeline, citizen notifications, resource state, human approval, dataset
// isolation and idempotency. Local PGlite only; no staging, no SMS, no real notifications.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let helper2
let n = 0
const PHONE = '+919800000017'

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
const worker = async () => {
  const r = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'scenario-worker', log: () => {} })
  assert.equal(r?.failed ?? 0, 0, 'no agent task failed')
  return r
}
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const key = (p) => `${p}-${String(++n).padStart(6, '0')}`
const waiting = (target) => t.query(
  `select id, agent, action_type, args, rationale, status from public.agent_actions
   where target_id = $1 and status in ('awaiting_approval', 'escalated') order by created_at`, [target])
const find = async (target, type) => (await waiting(target)).find((a) => a.action_type === type)
async function decide(action, decision = 'approve', { reason = 'Checked by the duty officer', mode = 'live_demo', idem } = {}) {
  return ok(admin, 'ops_decide_action', {
    p_idempotency_key: idem ?? key('decision'), p_action_id: action.id, p_decision: decision, p_reason: reason,
    p_dataset_mode: mode, p_args_patch: null,
  })
}
async function approve(action, opts) {
  const r = await decide(action, 'approve', opts)
  const [row] = await t.query('select status, error, decided_by from public.agent_actions where id = $1', [action.id])
  assert.equal(row.status, 'executed', `${action.action_type}: ${JSON.stringify(row.error ?? r)}`)
  assert.equal(row.decided_by, admin, 'a named person approved it')
  return r
}
const LOC = (i, dKm = 0, coordinates = true) => ({
  label: `Scenario ${i}`, locality: `Scenario ward ${i}`, taluk: 'Udupi', district: 'Udupi',
  ...(coordinates ? { latitude: 12.0 + i * 0.25 + dKm / 111, longitude: 74.9 } : {}),
})
async function submit(citizen, i, { summary, details = 'Water at the door.', trapped = null, injured = null, dKm = 0, coordinates = true, idem } = {}) {
  const k = idem ?? key('report')
  const r = await ok(citizen, 'ops_submit_report', {
    p_idempotency_key: k, p_simulation_run_id: null,
    p_report: {
      reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary, details,
      location: LOC(i, dKm, coordinates), reportedImpacts: { peopleTrapped: trapped, reportedInjuries: injured },
      reporter: { name: 'Reporter', phone: PHONE, contactPreference: 'phone' },
    },
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  return r.reportId
}
const incidentOf = async (report) => (await t.query(
  `select i.* from public.niriksha_incidents i join public.niriksha_incident_reports m on m.incident_id = i.id
   where m.report_id = $1 and m.ended_at is null`, [report]))[0]
const inbox = async (citizen) => (await ok(citizen, 'companion_my_notifications', { p_limit: 50 })).items
const audits = async (...ids) => (await t.query('select action from public.audit_records where entity_id = any($1)', [`{${ids.join(',')}}`])).map((r) => r.action)
const unitStatus = async (id) => (await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [id]))[0]
const openCount = async () => (await ok(admin, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).incidents.open

/** NIRIKSHA's proposal, approved by a person: the report gets its incident. */
async function grouped(report) {
  await worker()
  const p = await find(report, 'niriksha.consolidate_report')
  assert.ok(p, 'NIRIKSHA proposed a grouping and waits for a person (supervised)')
  await approve(p)
  await worker()
  return p
}
/** TATPAR's assessment approved, the report verified, RAKSHA's dispatch approved. */
async function dispatched(report, unitName) {
  const unit = await t.createUnit({ name: unitName })
  await t.query(`update public.sena_response_units set current_location = $2::jsonb where id = $1`,
    [unit, JSON.stringify({ latitude: (await t.query('select latitude from public.sanket_reports where id = $1', [report]))[0].latitude, longitude: 74.9 })])
  const assess = await find(report, 'tatpar.assess_incident')
  if (assess) await approve(assess)
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()
  const proposal = await find(report, 'raksha.dispatch_unit')
  assert.ok(proposal, 'RAKSHA proposed a dispatch')
  await approve(proposal, { reason: 'Closest available team' })
  const [order] = await t.query(`select * from public.sena_dispatch_orders where incident_id = $1 and status not in ('resolved', 'reassigned', 'cancelled')`, [report])
  assert.ok(order, 'an active order exists')
  await worker()
  return { order, proposal, unit: order.unit_id }
}
async function field(user, report, orderId, status, extra = {}) {
  return ok(user, 'ops_field_update', {
    p_idempotency_key: extra.idem ?? key('field'), p_incident_id: report, p_expected_order_id: orderId, p_status: status,
    p_note: extra.note ?? null, p_rescued_count: extra.rescued ?? null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo',
  })
}
/** Every citizen-facing item belongs to this report and carries no contact details or internal notes. */
function privateInbox(items, report, internal = []) {
  assert.ok(items.every((x) => x.reportId === report), 'only this report')
  const text = JSON.stringify(items)
  assert.ok(!text.includes(PHONE), 'no phone number')
  for (const note of internal) assert.ok(!text.includes(note), `internal note stays internal: ${note}`)
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer Asha' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Ravi' })
  helper2 = await t.createUser({ role: 'helper', displayName: 'Responder Nisha' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
})
after(async () => t?.db.close())

test('1. single citizen report: received, grouped by a person, assessed; nothing assigned yet', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const idem = key('report')
  const report = await submit(citizen, 1, { summary: 'Water inside the house near Kota temple', trapped: 2, idem })
  assert.equal(await submit(citizen, 1, { summary: 'Water inside the house near Kota temple', trapped: 2, idem }), report, 'idempotent submission')
  assert.equal((await t.query('select count(*)::int n from public.sanket_reports where owner_id = $1', [citizen]))[0].n, 1)

  await worker()
  const p = await find(report, 'niriksha.consolidate_report')
  assert.equal(p.args.decision, 'new')
  // Dataset isolation: a live proposal cannot be decided from a replay screen.
  const wrong = await decide(p, 'approve', { mode: 'replay' })
  assert.equal(wrong.ok, false)
  assert.equal((await t.query('select status from public.agent_actions where id = $1', [p.id]))[0].status, 'awaiting_approval')
  const idem2 = key('decision')
  await approve(p, { idem: idem2 })
  const replay = await decide(p, 'approve', { idem: idem2 })
  assert.equal(replay.replayed, true, 'a repeated decision is a replay')
  assert.equal((await t.query(`select count(*)::int n from public.niriksha_incident_reports where report_id = $1`, [report]))[0].n, 1, 'grouped once')
  await worker()
  const incident = await incidentOf(report)
  assert.equal(incident.status, 'open')
  assert.ok(await find(report, 'tatpar.assess_incident'), 'TATPAR proposes an assessment')
  const tasks = await t.query(`select status from public.agent_tasks where subject_id = $1 or payload::text like $2`, [report, `%${report}%`]).catch(() => [])
  assert.ok(tasks.every((x) => x.status !== 'failed'))

  assert.ok((await audits(report)).includes('report_created'))
  const items = await inbox(citizen)
  assert.ok(items.some((x) => x.kind === 'report_received'))
  privateInbox(items, report)
  assert.equal((await t.query('select count(*)::int n from public.sena_dispatch_orders where incident_id = $1', [report]))[0].n, 0, 'no unit before verification and approval')
})

test('2. same incident, different wording: linked after approval, one incident with two reporters', async () => {
  const [c1, c2] = [await t.createUser({ anonymous: true }), await t.createUser({ anonymous: true })]
  const a = await submit(c1, 2, { summary: 'Water entering house near Kota temple tank', details: 'Elderly couple stuck on the first floor.', trapped: 2 })
  await grouped(a)
  const incident = await incidentOf(a)
  const b = await submit(c2, 2, { summary: 'Flooding beside the Kota devasthana pond', details: 'Two old people upstairs, cannot come down.', trapped: 2, dKm: 0.2 })
  await worker()
  const p = await find(b, 'niriksha.consolidate_report')
  assert.equal(p.args.decision, 'link', p.rationale)
  assert.equal(p.args.incidentId, incident.id)
  await approve(p)
  await worker()
  assert.equal((await incidentOf(b)).id, incident.id)
  const [pic] = await t.query('select picture from public.niriksha_incident_pictures where incident_id = $1 order by id desc limit 1', [incident.id])
  assert.equal(pic.picture.reportCount, 2)
  assert.equal(pic.picture.reporterCount, 2)
  assert.ok(pic.picture.corroborated.length >= 1, 'facts confirmed by both reporters')
  const h = await ok(admin, 'ops_incident_history', { p_incident: incident.id })
  assert.ok(h.items.filter((x) => x.kind === 'decision' && x.title === 'niriksha.consolidate_report').every((x) => /by Duty Officer Asha/.test(x.approval)))
  privateInbox(await inbox(c2), b)
})

test('3. nearby unrelated incidents: never linked automatically; a person keeps them apart', async () => {
  const [c1, c2] = [await t.createUser({ anonymous: true }), await t.createUser({ anonymous: true })]
  const a = await submit(c1, 3, { summary: 'Water in the Kemmannu hospital basement', details: 'Generator room flooding.', trapped: 0 })
  await grouped(a)
  const b = await submit(c2, 3, { summary: 'Family stuck at Kemmannu bus stand', details: 'Three people on the shelter roof.', trapped: 3, dKm: 0.6 })
  await worker()
  const p = await find(b, 'niriksha.consolidate_report')
  assert.notEqual(p.args.decision, 'link')
  await approve(p)
  const ia = await incidentOf(a)
  const ib = await incidentOf(b)
  assert.notEqual(ia.id, ib.id, 'two separate incidents')
  const [cand] = await t.query(`select id, matched_report_id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])
  assert.ok(cand, 'kept for a person to decide')
  {
    const cmp = await ok(admin, 'niriksha_candidate_comparison', { p_candidate_id: cand.id })
    assert.equal(cmp.relationship.relationship, 'unrelated')
    const r = await ok(admin, 'niriksha_reject_match', { p_candidate_id: cand.id, p_note: 'Different places: hospital and bus stand' })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal((await t.query('select decision, reviewed_by from public.niriksha_match_candidates where id = $1', [cand.id]))[0].reviewed_by, admin)
  }
  assert.notEqual((await incidentOf(b)).id, ia.id)
})

test('4. contradictory reports: held for review, shown to staff and to the assigned responder', async () => {
  const [c1, c2] = [await t.createUser({ anonymous: true }), await t.createUser({ anonymous: true })]
  const a = await submit(c1, 4, { summary: 'Family trapped near Gangolli jetty', details: 'Four people on the roof.', trapped: 4 })
  await grouped(a)
  const b = await submit(c2, 4, { summary: 'Family near Gangolli jetty', details: 'Nobody is trapped, all evacuated to the school.', trapped: 0, dKm: 0.05 })
  await worker()
  const p = await find(b, 'niriksha.consolidate_report')
  assert.notEqual(p.args.decision, 'link', 'a contradiction is never linked automatically')
  await approve(p)
  const [cand] = await t.query(`select id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])
  assert.ok(cand, 'kept for a person to decide')
  const cmp = await ok(admin, 'niriksha_candidate_comparison', { p_candidate_id: cand.id })
  assert.equal(cmp.relationship.relationship, 'contradicting')
  assert.ok(cmp.hard >= 1)
  // The officer sees NIRIKSHA's verdict for each dimension, in a fixed order, with a reason and its version.
  assert.match(cmp.dimensions.algorithm, /^niriksha-/)
  assert.deepEqual(cmp.dimensions.items.map((d) => d.dimension), ['place', 'time', 'people', 'stage', 'needs', 'text'])
  assert.ok(cmp.dimensions.items.every((d) => ['agrees', 'compatible', 'conflicts', 'unknown'].includes(d.verdict) && d.reason))
  assert.equal(cmp.dimensions.items.find((d) => d.dimension === 'place').verdict, 'agrees', '50 m apart, same bank')
  // Opening the comparison changes nothing.
  assert.equal((await t.query('select decision from public.niriksha_match_candidates where id = $1', [cand.id]))[0].decision, 'pending')
  const { error: citizenError } = await t.rpc(c1, 'niriksha_candidate_comparison', { p_candidate_id: cand.id })
  assert.match(citizenError?.message ?? '', /helper access is required/, 'a citizen cannot read the comparison')
  // The responder assigned to A sees the open contradiction before acting.
  await t.moveReportToReview(admin, a)
  await ok(admin, 'assign_sanket_report', { p_report_id: a, p_helper_id: helper, p_note: 'Taking this one' })
  const e = await ok(helper, 'companion_incident_evidence', { p_report_id: a, p_dataset_mode: 'live_demo' })
  assert.ok(e.checks.some((c) => /^Waiting for review: .*trapped/i.test(c)), JSON.stringify(e.checks))
  assert.ok(!JSON.stringify(e).includes(PHONE))
  // Both reports are preserved unchanged.
  assert.equal((await t.query('select count(*)::int n from public.sanket_reports where id in ($1, $2)', [a, b]))[0].n, 2)
})

test('5. missing information: no coordinates and no counts; never auto-linked, unknowns stated', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 5, { summary: 'Help needed, water rising', details: 'Please send someone.', coordinates: false })
  await grouped(report)
  const incident = await incidentOf(report)
  const [pic] = await t.query('select picture from public.niriksha_incident_pictures where incident_id = $1 order by id desc limit 1', [incident.id])
  const missing = pic.picture.missing.join(' | ')
  assert.match(missing, /trapped/)
  assert.match(missing, /coordinates/)
  const assess = await find(report, 'tatpar.assess_incident')
  assert.ok(assess, 'TATPAR proposes an assessment')
  await approve(assess)
  const [a] = await t.query('select confidence from public.medha_incident_analysis where report_id = $1', [report])
  assert.ok(Number(a.confidence) < 0.9, `confidence reflects missing details (${a.confidence})`)
  // A second vague report nearby is not merged into it automatically.
  const other = await t.createUser({ anonymous: true })
  const b = await submit(other, 5, { summary: 'Water rising near the road', details: 'Need help.', coordinates: false })
  await worker()
  assert.notEqual((await find(b, 'niriksha.consolidate_report')).args.decision, 'link')
})

test('6. severity change after responder evidence: TATPAR reassesses, a person approves, notes stay internal', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 6, { summary: 'Family on the roof at Kodi', details: 'Three people.', trapped: 3 })
  await grouped(report)
  const { order } = await dispatched(report, 'Scenario 6 boat team')
  const [before] = await t.query('select score from public.medha_incident_analysis where report_id = $1', [report])
  assert.equal((await ok(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: report, p_dataset_mode: 'live_demo' })).ok, true)
  const note = 'Bridge road under water, wall collapsed next to the house'
  assert.equal((await field(helper, report, order.id, 'blocked', { note })).ok, true)
  await worker()
  const re = (await waiting(report)).find((a) => a.action_type === 'tatpar.assess_incident' && a.args.fieldStatus === 'blocked')
  assert.ok(re, 'field-aware reassessment proposed, not applied')
  assert.equal((await t.query('select score from public.medha_incident_analysis where report_id = $1', [report]))[0].score, before.score, 'unchanged until approved')
  await approve(re, { reason: 'Team blocked; raise priority' })
  const [after] = await t.query('select score, algorithm_version from public.medha_incident_analysis where report_id = $1', [report])
  assert.ok(after.score > before.score)
  assert.equal(after.algorithm_version, 'medha-rules-v6')
  assert.ok(await find(report, 'raksha.review_response'), 'RAKSHA asks a person to review the blocked team')
  assert.equal((await t.query('select status from public.sena_dispatch_orders where id = $1', [order.id]))[0].status, 'dispatched', 'no order changed by an agent')
  privateInbox(await inbox(citizen), report, [note])
})

test('7. no suitable resource: an honest escalation, never a unit from another dataset', async () => {
  // Test-fixture dataset ([STG] reports, UNIT-STGTEST- units, decided from the qa screen). Its only
  // capable unit is resting; live units are available but belong to another dataset.
  const citizen = await t.createUser({ role: 'victim', displayName: '[STG] Citizen' })
  await t.createUnit({ id: 'UNIT-STGTEST-scn7', name: '[STG] Scenario 7 boat' })
  await t.query(`update public.sena_response_units set capabilities = '{water_rescue,boat}', status = 'rest' where id = 'UNIT-STGTEST-scn7'`)
  const report = await t.createReport(citizen, { summary: '[STG] Family on a roof at Hebri', category: 'flooding', assistanceNeeds: ['rescue'], location: LOC(7) })
  await worker()
  const p = await find(report, 'niriksha.consolidate_report')
  const live = await decide(p, 'approve', { mode: 'live_demo' })
  assert.equal(live.ok, false, 'a test-fixture proposal cannot be decided from the live screen')
  await approve(p, { mode: 'qa' })
  await worker()
  const assess = await find(report, 'tatpar.assess_incident')
  assert.ok(assess)
  await approve(assess, { mode: 'qa' })
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()
  assert.ok((await t.query(`select id from public.sena_response_units where id not like 'UNIT-STGTEST-%' and status = 'available'`)).length > 0, 'live units are free but must not be used')
  const all = await waiting(report)
  assert.ok(!all.some((a) => a.action_type === 'raksha.dispatch_unit'), 'no dispatch proposal with a unit from another dataset')
  const esc = all.find((a) => a.action_type === 'raksha.no_suitable_unit')
  assert.ok(esc, `escalated (${all.map((a) => a.action_type).join(', ')})`)
  assert.equal(esc.status, 'escalated')
  assert.ok(esc.args.considered.some((u) => u.id === 'UNIT-STGTEST-scn7'), 'the resting fixture unit is explained')
  assert.ok(!esc.args.considered.some((u) => !String(u.id).startsWith('UNIT-STGTEST-')), 'only units of its own dataset are considered')
  assert.ok(esc.args.nextSteps.some((x) => /rest/i.test(x)))
  await approve(esc, { mode: 'qa', reason: 'Requesting a team from the district' })
  assert.equal((await t.query('select count(*)::int n from public.sena_dispatch_orders where incident_id = $1', [report]))[0].n, 0, 'acknowledging dispatches nothing')
  const items = await inbox(citizen)
  assert.ok(items.some((x) => /No team assigned yet/.test(x.title ?? '')), 'the citizen is told honestly')
})

test('8. concurrent assignment race: one claim and one active order win; the rest are refused', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 8, { summary: 'Bus stranded near Uppinakudru', details: 'Passengers inside.', trapped: 20 })
  await grouped(report)
  const { order, unit } = await dispatched(report, 'Scenario 8 team')
  const [c1, c2] = await Promise.all([
    t.rpc(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: report, p_dataset_mode: 'live_demo' }),
    t.rpc(helper2, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: report, p_dataset_mode: 'live_demo' }),
  ])
  const outcomes = [c1.data, c2.data]
  assert.equal(outcomes.filter((x) => x?.ok).length, 1, JSON.stringify(outcomes))
  assert.equal(outcomes.find((x) => !x?.ok).code, 'already_claimed')
  assert.equal((await t.query('select count(*)::int n from public.sanket_report_assignments where report_id = $1 and ended_at is null', [report]))[0].n, 1)
  // A second dispatch for the same incident cannot create a second active order.
  const spare = await t.createUnit({ name: 'Scenario 8 spare' })
  const second = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('dispatch'), p_incident_id: report, p_unit_id: spare, p_priority: 'high', p_mission_brief: 'Second team', p_dataset_mode: 'live_demo' })
  assert.equal(second.ok, false)
  assert.equal((await t.query(`select count(*)::int n from public.sena_dispatch_orders where incident_id = $1 and status not in ('resolved', 'reassigned', 'cancelled')`, [report]))[0].n, 1)
  assert.equal((await unitStatus(unit)).assigned_incident_id, report)
  assert.equal((await unitStatus(spare)).status, 'available')
  assert.ok(order.id)
})

test('9. approval and cancellation: a rejected dispatch changes nothing; a cancelled one frees the unit and tells the citizen', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 9, { summary: 'Students trapped in Moodbidri hostel', details: 'Twenty on the second floor.', trapped: 20 })
  await grouped(report)
  const unit = await t.createUnit({ name: 'Scenario 9 team' })
  const assess = await find(report, 'tatpar.assess_incident')
  if (assess) await approve(assess)
  await t.moveReportToReview(admin, report)
  await t.verifyReport(admin, report)
  await worker()
  const first = await find(report, 'raksha.dispatch_unit')
  await decide(first, 'reject', { reason: 'Waiting for the road report first' })
  assert.equal((await t.query('select status, decided_by from public.agent_actions where id = $1', [first.id]))[0].status, 'rejected')
  assert.equal((await t.query('select count(*)::int n from public.sena_dispatch_orders where incident_id = $1', [report]))[0].n, 0, 'rejection dispatches nothing')

  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: key('dispatch'), p_incident_id: report, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Evacuate the hostel', p_dataset_mode: 'live_demo' })
  assert.equal(d.ok, true, JSON.stringify(d))
  await worker()
  const reason = 'The hostel was evacuated by the college bus'
  const cancelKey = key('cancel')
  const c = await ok(admin, 'ops_cancel_dispatch', { p_idempotency_key: cancelKey, p_incident_id: report, p_expected_order_id: d.order.id, p_reason: reason, p_dataset_mode: 'live_demo' })
  assert.equal(c.ok, true, JSON.stringify(c))
  const again = await ok(admin, 'ops_cancel_dispatch', { p_idempotency_key: cancelKey, p_incident_id: report, p_expected_order_id: d.order.id, p_reason: reason, p_dataset_mode: 'live_demo' })
  assert.equal(again.replayed, true, 'a repeated cancel is a replay')
  assert.equal((await audits(d.order.id, report)).filter((x) => x === 'sena_dispatch_cancelled').length, 1, 'cancelled once')
  const [o] = await t.query('select status, cancelled_by, cancellation_reason from public.sena_dispatch_orders where id = $1', [d.order.id])
  assert.equal(o.status, 'cancelled')
  assert.equal(o.cancelled_by, admin)
  assert.equal((await unitStatus(unit)).status, 'available')
  assert.equal((await t.query('select status::text s from public.sanket_reports where id = $1', [report]))[0].s, 'under_review')
  assert.ok((await audits(d.order.id, report)).includes('sena_dispatch_cancelled'))
  await worker()
  const items = await inbox(citizen)
  assert.ok(items.some((x) => /stood down/i.test(x.title ?? '')), JSON.stringify(items.map((x) => x.title)))
  privateInbox(items, report)
  assert.ok((await waiting(report)).some((a) => a.agent === 'SANDESH'), 'SANDESH drafts a message, which waits for a person')
})

test('10. notifications and responder updates: honest states, in order, drafts hidden until approved', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 10, { summary: 'Fishermen colony flooded at Malpe harbour', details: 'Families on terraces.', trapped: 12 })
  await grouped(report)
  const { order } = await dispatched(report, 'Scenario 10 team')
  await ok(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: report, p_dataset_mode: 'live_demo' })
  await field(helper, report, order.id, 'en_route')
  await field(helper, report, order.id, 'on_scene', { note: 'Two boats at the jetty' })
  await worker()
  const drafts = (await waiting(report)).filter((a) => a.agent === 'SANDESH')
  assert.ok(drafts.length >= 1)
  const before = (await inbox(citizen)).filter((x) => x.kind === 'team_message').length
  assert.equal(before, 0, 'a draft is not shown until a person approves it')
  for (const a of drafts) await approve(a)
  const items = await inbox(citizen)
  const kinds = items.map((x) => x.kind).reverse()
  for (const k of ['report_received', 'team_assigned', 'team_on_the_way', 'team_message']) assert.ok(kinds.includes(k), `${k} in ${kinds.join(', ')}`)
  assert.ok(kinds.indexOf('report_received') < kinds.indexOf('team_assigned'))
  privateInbox(items, report, ['Two boats at the jetty'])
  // Shown in the app is the only delivery claimed; there is no SMS.
  const h = await ok(admin, 'ops_incident_history', { p_incident: (await incidentOf(report)).id })
  const shown = h.items.filter((x) => x.kind === 'notification')
  assert.ok(shown.length >= 4 && shown.every((x) => /shown in the app/.test(x.outcome)), JSON.stringify(shown.map((x) => x.outcome)))
  assert.ok(!JSON.stringify(h).match(/sms|msg91|delivered by text/i))
})

test('11. incident resolution: report, incident and unit all settle; nothing reopens on replay', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const report = await submit(citizen, 11, { summary: 'Pregnant woman stuck at home in Mabukala', details: 'House near the mosque.', trapped: 1 })
  await grouped(report)
  const { order, unit } = await dispatched(report, 'Scenario 11 team')
  const openBefore = await openCount()
  await ok(helper, 'companion_claim_incident', { p_idempotency_key: key('claim'), p_report_id: report, p_dataset_mode: 'live_demo' })
  await field(helper, report, order.id, 'on_scene')
  const rescueKey = key('field')
  assert.equal((await field(helper, report, order.id, 'rescued', { rescued: 1, idem: rescueKey })).ok, true)
  const replay = await field(helper, report, order.id, 'rescued', { rescued: 1, idem: rescueKey })
  assert.equal(replay.replayed, true, 'a repeated rescue is a replay')
  await worker()

  assert.equal((await t.query('select status::text s from public.sanket_reports where id = $1', [report]))[0].s, 'resolved')
  const incident = await incidentOf(report)
  assert.equal(incident.status, 'resolved', 'the incident record itself is resolved')
  assert.equal((await t.query('select status from public.sena_dispatch_orders where id = $1', [order.id]))[0].status, 'resolved')
  assert.equal((await unitStatus(unit)).status, 'available', 'the unit is free again')
  assert.equal(await openCount(), openBefore - 1)
  const late = await field(helper, report, order.id, 'en_route')
  assert.equal(late.ok, false, 'no field updates after resolution')
  for (const a of (await waiting(report)).filter((x) => x.agent === 'SANDESH')) await approve(a)
  const items = await inbox(citizen)
  assert.ok(items.some((x) => x.kind === 'incident_resolved'))
  privateInbox(items, report)
  const actions = await audits(report, order.id, incident.id)
  for (const a of ['report_created', 'sena_unit_dispatched', 'sena_dispatch_resolved', 'niriksha_incident_resolved']) assert.ok(actions.includes(a), `audit ${a}`)
  const [mine] = (await ok(citizen, 'companion_my_reports', {})).filter((r) => r.id === report)
  assert.equal(mine.status, 'resolved')
})

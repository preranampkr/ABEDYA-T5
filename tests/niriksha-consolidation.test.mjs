// End-to-end consolidation through the real worker runtime and agents: linking,
// one dispatch per incident, SANDESH exactly-once notifications, unlinking after
// dispatch, and primary replacement that never rewrites dispatch history.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let n
let citizen
let otherCitizen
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
const log = []
const work = async () => {
  const result = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'test-worker', log: (l) => log.push(l) })
  assert.equal(result.failed, 0, log.join('\n'))
  return result
}

before(async () => {
  t = await createTestDb()
  n = niriksha(t)
  citizen = await t.createUser()
  otherCitizen = await t.createUser()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
})

after(async () => {
  await t?.db.close()
})

const UNIT_BASE = { label: 'Udupi base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.3409, longitude: 74.7421 }

/** A simulated run with one rescue unit, a report, and a duplicate from another citizen 200 m away. */
async function duplicateScenario() {
  const run = await n.run()
  const unit = (await n.service('sim_create_unit', { p_run_id: run, p_unit: { name: 'Swift Water Team', agency: 'SDRF', capabilities: ['water_rescue', 'evacuation'], location: UNIT_BASE } })).data
  const primary = await n.report(run, citizen, { summary: 'Sita river overflows, family on temple roof near school', urgency: 'high' })
  const duplicate = await n.report(run, otherCitizen, { kmNorth: 0.2, summary: 'Family stranded on temple roof by Sita river, school road', urgency: 'critical' })
  await work()
  const p = await n.membership(primary)
  const d = await n.membership(duplicate)
  return { run, unit, primary, duplicate, incident: p.incident_id, primaryMembership: p, duplicateMembership: d }
}

const messagesFor = (report) => t.query(
  `select body, incident_id, source_event_id::int, logical_key from public.sandesh_messages where report_id = $1 order by published_at, logical_key`, [report])
const ordersFor = (run) => t.query(
  `select o.id, o.incident_id, o.status, o.priority from public.sena_dispatch_orders o join public.sanket_reports r on r.id = o.incident_id
   where r.simulation_run_id = $1 order by o.dispatched_at`, [run])

test('a duplicate is linked: one incident, one dispatch, both citizens informed once', async () => {
  const s = await duplicateScenario()
  assert.equal(s.duplicateMembership.incident_id, s.incident)
  assert.deepEqual([s.primaryMembership.role, s.duplicateMembership.role], ['primary', 'linked'])

  const orders = await ordersFor(s.run)
  assert.equal(orders.length, 1, 'one dispatch for the incident')
  assert.equal(orders[0].incident_id, s.primary)
  const [link] = await t.query('select incident_id from public.niriksha_dispatch_links where order_id = $1', [orders[0].id])
  assert.equal(link.incident_id, s.incident)

  // Every report keeps its own assessment; only the primary is verified by TATPAR.
  const assessed = await t.query('select report_id from public.medha_incident_analysis where report_id = any($1::text[])', [`{${s.primary},${s.duplicate}}`])
  assert.equal(assessed.length, 2)
  const [dup] = await t.query('select verification_status from public.sanket_reports where id = $1', [s.duplicate])
  assert.equal(dup.verification_status, 'unverified')

  const primaryMessages = await messagesFor(s.primary)
  const duplicateMessages = await messagesFor(s.duplicate)
  assert.deepEqual(primaryMessages.map((m) => m.logical_key.split(':')[0]), ['sandesh.ack', 'sandesh.dispatch'])
  assert.deepEqual(duplicateMessages.map((m) => m.logical_key.split(':')[0]).sort(), ['sandesh.dispatch', 'sandesh.linked'])
  assert.ok([...primaryMessages, ...duplicateMessages].every((m) => m.incident_id === s.incident), 'every message names the incident')
  const linked = duplicateMessages.find((m) => m.logical_key.startsWith('sandesh.linked:'))
  assert.equal(linked.logical_key, `sandesh.linked:${s.duplicateMembership.id}`)
  assert.match(linked.body, new RegExp(`linked to incident ${s.incident}`))

  // Each message cites the event it came from.
  for (const m of [...primaryMessages, ...duplicateMessages]) {
    const [event] = await t.query('select event_type, payload from public.agent_events where id = $1', [m.source_event_id])
    const expected = { 'sandesh.ack': 'incident.assessed', 'sandesh.linked': 'incident.consolidated', 'sandesh.dispatch': 'dispatch.committed' }[m.logical_key.split(':')[0]]
    assert.equal(event.event_type, expected)
  }
})

test('SANDESH is exactly-once per logical notification, even when every task is replayed', async () => {
  const s = await duplicateScenario()
  await n.service('sim_field_update', { p_run_id: s.run, p_incident_id: s.primary, p_stage: 'on_scene' })
  await work()
  const before = (await t.query('select count(*)::int as n from public.sandesh_messages where report_id = any($1::text[])', [`{${s.primary},${s.duplicate}}`]))[0].n
  assert.equal(before, 6, 'ack, linked, two dispatch notices and two stage updates')

  // Replay: every SANDESH task for this run runs again.
  await t.query(`update public.agent_tasks set status = 'pending', attempt = 0, run_after = now()
                 where agent = 'SANDESH' and simulation_run_id = $1`, [s.run])
  await work()
  const afterReplay = (await t.query('select count(*)::int as n from public.sandesh_messages where report_id = any($1::text[])', [`{${s.primary},${s.duplicate}}`]))[0].n
  assert.equal(afterReplay, before, 'no message is sent twice')

  // The database itself refuses a second row for the same logical notification.
  const [existing] = await t.query(`select * from public.sandesh_messages where report_id = $1 and logical_key like 'sandesh.stage:%'`, [s.duplicate])
  await assert.rejects(t.query(
    `insert into public.sandesh_messages (audience, report_id, body, fact_refs, composed_by, logical_key)
     values ('citizen', $1, 'again', '["1"]', 'template', $2)`, [s.duplicate, existing.logical_key]), /sandesh_messages_logical_key_unique/)
  const stages = await t.query(`select report_id, logical_key from public.sandesh_messages where logical_key like 'sandesh.stage:%' and report_id = any($1::text[]) order by report_id`, [`{${s.primary},${s.duplicate}}`])
  assert.deepEqual(stages.map((m) => m.report_id).sort(), [s.primary, s.duplicate].sort(), 'one stage update per member')
})

test('unlinking after dispatch keeps all history, re-flows the report and stops contradictory updates', async () => {
  const s = await duplicateScenario()
  const [order] = await ordersFor(s.run)
  const messagesBefore = await messagesFor(s.duplicate)

  assert.equal((await t.rpc(citizen, 'niriksha_unlink_report', { p_report_id: s.duplicate, p_reason: 'Different building' })).data.code, 'forbidden')
  assert.equal((await t.rpc(helper, 'niriksha_unlink_report', { p_report_id: s.primary, p_reason: 'Primary cannot be unlinked' })).data.code, 'primary_cannot_be_unlinked')
  const unlinked = (await t.rpc(helper, 'niriksha_unlink_report', { p_report_id: s.duplicate, p_reason: 'Caller confirmed a different building' })).data
  assert.equal(unlinked.ok, true, JSON.stringify(unlinked))
  assert.equal(unlinked.previousIncidentId, s.incident)
  await work()

  // History is intact: the old order, its link and every message already sent.
  const [orderAfter] = await t.query('select id, incident_id, status, priority from public.sena_dispatch_orders where id = $1', [order.id])
  assert.deepEqual(orderAfter, order)
  assert.equal((await t.query('select incident_id from public.niriksha_dispatch_links where order_id = $1', [order.id]))[0].incident_id, s.incident)
  const messagesAfter = await messagesFor(s.duplicate)
  assert.deepEqual(messagesAfter.slice(0, messagesBefore.length), messagesBefore)
  const ended = await t.query('select end_reason from public.niriksha_incident_reports where id = $1', [s.duplicateMembership.id])
  assert.equal(ended[0].end_reason, 'unlinked')

  // The report is its own incident now, with one correction message.
  const now = await n.membership(s.duplicate)
  assert.equal(now.incident_id, unlinked.incidentId)
  assert.equal(now.role, 'primary')
  const corrections = messagesAfter.filter((m) => m.logical_key.startsWith('sandesh.unlinked:'))
  assert.equal(corrections.length, 1)
  assert.equal(corrections[0].logical_key, `sandesh.unlinked:${s.duplicateMembership.id}`)
  assert.match(corrections[0].body, new RegExp(`tracked separately as incident ${unlinked.incidentId}.*${s.incident} no longer apply`))

  // A later stage of the old incident's order reaches the primary only.
  await n.service('sim_field_update', { p_run_id: s.run, p_incident_id: s.primary, p_stage: 'on_scene' })
  await work()
  const stageMessages = await t.query(`select report_id from public.sandesh_messages where logical_key like $1`, [`sandesh.stage:${order.id}:%`])
  assert.deepEqual(stageMessages.map((m) => m.report_id), [s.primary], 'no stage update reaches the unlinked report')

  // The separated report flows like any new incident: assessed, verified, and (no unit left) escalated to a human.
  const actions = await t.query(`select action_type, status from public.agent_actions where target_id = $1 order by created_at`, [s.duplicate])
  assert.ok(actions.some((a) => a.action_type === 'tatpar.verify_incident' && a.status === 'executed'))
  // No unit left: RAKSHA escalates "no suitable unit" (20270102000200), never a dispatch proposal without a unit.
  assert.ok(actions.some((a) => a.action_type === 'raksha.no_suitable_unit' && a.status === 'escalated'))
  assert.ok(!actions.some((a) => a.action_type === 'raksha.dispatch_unit'))
})

test('a disputed primary is reviewed by a person; replacement keeps the order and never dispatches twice', async () => {
  const s = await duplicateScenario()
  const [order] = await ordersFor(s.run)
  const historyBefore = await t.query('select report_id, assessed_at::text from public.medha_incident_analysis where report_id = $1', [s.primary])

  await t.query(`update public.sanket_reports set verification_status = 'disputed' where id = $1`, [s.primary])
  await work()
  const [decision] = await t.query(`select id, status, args from public.agent_actions where action_type = 'niriksha.replace_primary' and target_id = $1`, [s.incident])
  assert.equal(decision.status, 'escalated', 'never replaced automatically')
  assert.equal(decision.args.newReportId, s.duplicate)
  assert.equal((await n.membership(s.primary)).role, 'primary', 'nothing changes until a person decides')

  const approved = (await t.rpc(helper, 'agent_decide_action', { p_action_id: decision.id, p_decision: 'approve', p_reason: 'Caller retracted; neighbour report confirmed' })).data
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.equal((await n.membership(s.duplicate)).role, 'primary')
  assert.equal((await n.membership(s.primary)).role, 'linked')
  await work()

  // The order keeps its report; the incident still owns it; no second order exists.
  const [orderAfter] = await t.query('select id, incident_id, status from public.sena_dispatch_orders where id = $1', [order.id])
  assert.equal(orderAfter.incident_id, s.primary)
  assert.equal((await ordersFor(s.run)).length, 1, 'no second order after the primary change')
  assert.deepEqual(await t.query('select report_id, assessed_at::text from public.medha_incident_analysis where report_id = $1', [s.primary]), historyBefore)
  const [history] = await t.query('select old_report_id, new_report_id, actor_kind from public.niriksha_primary_history where incident_id = $1', [s.incident])
  assert.deepEqual(history, { old_report_id: s.primary, new_report_id: s.duplicate, actor_kind: 'human' })

  // Even a direct RAKSHA proposal for the new primary is refused by the incident-level guard.
  const proposal = (await n.service('agent_propose_action', {
    p_task_id: null, p_agent: 'RAKSHA', p_action_type: 'raksha.dispatch_unit', p_target_id: s.duplicate,
    p_args: { unitId: s.unit, priority: 'high', missionBrief: 'Second unit', requiredCapabilities: [] },
    p_rationale: 'test', p_idempotency_key: `test-second-order-${s.duplicate}`,
  })).data
  assert.equal(proposal.status, 'escalated')
  assert.ok(proposal.guards.some((g) => g.guard === 'incident_no_active_order' && g.result === 'fail'))
})

test('helper decisions are audited and refuse unsafe merges', async () => {
  const run = await n.run()
  const a = await n.report(run, citizen, { summary: 'Water entered our houses near the temple' })
  await n.consolidate(a)
  const b = await n.report(run, citizen, { kmNorth: 0.3, summary: 'Ward 4 street submerged, elderly stuck' })
  assert.equal((await n.consolidate(b)).decision, 'review')
  const [candidate] = await t.query('select id::int from public.niriksha_match_candidates where report_id = $1', [b])

  assert.equal((await t.rpc(citizen, 'niriksha_reject_match', { p_candidate_id: candidate.id, p_note: 'not mine' })).data.code, 'forbidden')
  const rejected = (await t.rpc(helper, 'niriksha_reject_match', { p_candidate_id: candidate.id, p_note: 'Different streets, confirmed' })).data
  assert.equal(rejected.ok, true)
  assert.equal((await t.rpc(helper, 'niriksha_confirm_match', { p_candidate_id: candidate.id, p_note: 'changed my mind' })).data.code, 'candidate_not_pending')
  assert.notEqual((await n.membership(a)).incident_id, (await n.membership(b)).incident_id, 'rejected: they stay separate')

  // A source incident with a dispatch is never merged.
  const c = await n.report(run, citizen, { kmNorth: 0.25, summary: 'Kokkarne bus stand waist deep' })
  assert.equal((await n.consolidate(c)).decision, 'review')
  const unit = (await n.service('sim_create_unit', { p_run_id: run, p_unit: { name: 'Team C', agency: 'SDRF', capabilities: ['water_rescue'], location: UNIT_BASE } })).data
  await t.query(`update public.sanket_reports set verification_status = 'verified', verified_at = now(), verified_by_agent = 'TATPAR agent' where id = $1`, [c])
  const dispatched = (await t.query(`select public.sena_commit_assignment_core(null, 'agent', 'RAKSHA agent', $1, $2, 'high', 'Go') as r`, [c, unit]))[0].r
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))
  const [cCandidate] = await t.query('select id::int from public.niriksha_match_candidates where report_id = $1', [c])
  assert.equal((await t.rpc(helper, 'niriksha_confirm_match', { p_candidate_id: cCandidate.id, p_note: 'Same place' })).data.code, 'source_has_dispatch')

  const audit = await t.query(`select action from public.audit_records where action like 'niriksha_%' and entity_id = $1 order by created_at`, [(await n.membership(a)).incident_id])
  assert.ok(audit.some((r) => r.action === 'niriksha_match_rejected'))
})

test('simulated and real reports never consolidate together; authenticated users cannot call worker RPCs', async () => {
  const run = await n.run()
  const sim = await n.report(run, citizen)
  await n.consolidate(sim)
  const real = await t.createReport(citizen, {
    summary: 'Temple school roof boat', location: { label: 'x', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.43, longitude: 74.74 },
  })
  assert.equal((await n.consolidate(real)).decision, 'new')
  for (const name of ['niriksha_report_context', 'niriksha_incident_context', 'niriksha_order_recipients']) {
    const { error } = await t.rpc(helper, name, {})
    assert.ok(error, `${name} is service-role only`)
  }
})

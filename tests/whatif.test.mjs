// What-if runs (sim_whatif_start): the live picture is copied into a simulation run, one change is
// applied, and the real worker and agents react to the copy only. Live records, assignments and
// citizen notifications never change. Local PGlite only.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let citizen
let n = 0
let live // { a, b, unitA, spare, resting, incA, incB, orderA }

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
  const r = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'whatif-worker', log: () => {} })
  assert.equal(r?.failed ?? 0, 0, 'no agent task failed')
}
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const key = (p) => `${p}-${String(++n).padStart(6, '0')}`
const waiting = (target, type) => t.query(
  `select * from public.agent_actions where target_id = $1 and action_type = $2 and status in ('awaiting_approval', 'escalated')`, [target, type])
async function approveAll(target, type) {
  for (const a of await waiting(target, type)) {
    const r = await ok(admin, 'ops_decide_action', { p_idempotency_key: key('d'), p_action_id: a.id, p_decision: 'approve', p_reason: 'Checked', p_dataset_mode: 'live_demo', p_args_patch: null })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
}
const whatif = (kind, params, by = admin) => t.rpc(null, 'sim_whatif_start', { p_kind: kind, p_started_by: by, p_params: params }, 'service_role')
const place = (lat) => ({ label: 'Ward', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: lat, longitude: 74.74 })

async function submit(summary, lat, trapped) {
  const r = await ok(citizen, 'ops_submit_report', {
    p_idempotency_key: key('r'), p_simulation_run_id: null,
    p_report: {
      reportType: 'sos', category: 'flooding', urgency: 'critical', assistanceNeeds: ['rescue'], summary, details: 'Water up to the windows, family on the roof.',
      location: place(lat), reportedImpacts: { peopleTrapped: trapped, reportedInjuries: 1 },
      reporter: { name: 'Citizen Private Name', phone: '+919811111111', contactPreference: 'phone' },
    },
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  return r.reportId
}
async function unit(name, lat, status = 'available') {
  const id = await t.createUnit({ name, status })
  await t.query('update public.sena_response_units set current_location = $2::jsonb, capabilities = $3 where id = $1',
    [id, JSON.stringify({ latitude: lat, longitude: 74.74 }), '{water_rescue,evacuation}'])
  return id
}
/** Everything live, for the "unchanged" checks. */
const liveState = async () => ({
  reports: await t.query(`select id, status, verification_status, summary, updated_at from public.sanket_reports where simulation_run_id is null order by id`),
  orders: await t.query(`select id, incident_id, unit_id, status, updated_at, field_logs from public.sena_dispatch_orders where incident_id in (select id from public.sanket_reports where simulation_run_id is null) order by id`),
  units: await t.query(`select id, status, assigned_incident_id, updated_at from public.sena_response_units where simulation_run_id is null order by id`),
  incidents: await t.query(`select id, status, primary_membership_id, priority_snapshot from public.niriksha_incidents where simulation_run_id is null order by id`),
  notifications: await t.query(`select count(*)::int n from public.citizen_notifications`),
  liveActions: await t.query(`select id, status from public.agent_actions where simulation_run_id is null order by id`),
  fieldReports: await t.query(`select id from public.ops_field_reports where simulation_run_id is null order by id`),
})
const incidentOf = async (report) => (await t.query(
  `select i.* from public.niriksha_incidents i join public.niriksha_incident_reports m on m.incident_id = i.id where m.report_id = $1 and m.ended_at is null`, [report]))[0]
const runNotes = async (runId) => (await t.query('select status, notes from public.simulation_runs where id = $1', [runId]))[0]

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  helper = await t.createUser({ role: 'helper', displayName: 'Helper' })
  citizen = await t.createUser({ displayName: 'Citizen' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)

  // Live picture: A is dispatched, B is verified without a unit; one spare unit and one resting.
  const a = await submit('Family trapped on a roof near Brahmavar bridge', 13.43, 5)
  const b = await submit('Houses flooded at Barkur riverside, elderly couple inside', 13.50, 2)
  const unitA = await unit('Boat Alpha', 13.431)
  const spare = await unit('Boat Spare', 13.52)
  const resting = await unit('Boat Resting', 13.44, 'rest')
  await worker()
  await approveAll(a, 'niriksha.consolidate_report')
  await approveAll(b, 'niriksha.consolidate_report')
  await worker()
  for (const r of [a, b]) {
    await t.moveReportToReview(admin, r)
    await t.verifyReport(admin, r)
  }
  await worker()
  // RAKSHA proposes a unit for each; a person approves only A's, with Boat Alpha.
  const [propA] = await waiting(a, 'raksha.dispatch_unit')
  assert.ok(propA, 'RAKSHA proposed a unit for A')
  const r = await ok(admin, 'ops_decide_action', { p_idempotency_key: key('d'), p_action_id: propA.id, p_decision: 'approve', p_reason: 'Closest', p_dataset_mode: 'live_demo', p_args_patch: { unitId: unitA } })
  assert.equal(r.ok, true, JSON.stringify(r))
  await worker()
  const [orderA] = await t.query(`select * from public.sena_dispatch_orders where incident_id = $1 and status not in ('resolved','reassigned','cancelled')`, [a])
  assert.ok(orderA, 'A is dispatched')
  live = { a, b, unitA, spare, resting, incA: (await incidentOf(a)).id, incB: (await incidentOf(b)).id, orderA }
})
after(async () => t?.db.close())

test('only administrators start a what-if, only through the service role, with a valid change', async () => {
  for (const role of ['anon', 'authenticated']) {
    const { error } = await t.rpc(admin, 'sim_whatif_start', { p_kind: 'unit_unavailable', p_started_by: admin, p_params: { unitId: live.spare } }, role)
    assert.ok(error, `${role} cannot call it`)
  }
  assert.match((await whatif('unit_unavailable', { unitId: live.spare }, helper)).error?.message ?? '', /administrator/)
  assert.match((await whatif('delete_everything', {})).error?.message ?? '', /kind must be/)
  assert.match((await whatif('unit_unavailable', { unitId: 'UNIT-NOPE' })).error?.message ?? '', /live response unit/)
  assert.match((await whatif('contradicting_report', { incidentId: 'INC-9999' })).error?.message ?? '', /open live incident/)
  assert.match((await whatif('new_critical_incident', {})).error?.message ?? '', /nearIncidentId, or latitude and longitude/)
  assert.equal((await t.query(`select count(*)::int n from public.simulation_runs where notes ? 'whatif'`))[0].n, 0, 'a refused request creates no run')
})

test('the copy has the live structure, no citizen text or identity, and the live assignment', async () => {
  const before = await liveState()
  const { data, error } = await whatif('new_critical_incident', { nearIncidentId: live.incA })
  assert.equal(error, null, error?.message)
  assert.equal(data.ok, true)
  const liveUnits = (await t.query(`select count(*)::int n from public.sena_response_units where simulation_run_id is null and id not like 'UNIT-STGTEST-%'`))[0].n
  assert.deepEqual(data.copied, { units: liveUnits, incidents: 2, orders: 1 }, 'every live unit, every open live incident, the one active order')
  const { notes } = await runNotes(data.runId)
  const w = notes.whatif
  const copyA = w.reports[live.a]
  const copyB = w.reports[live.b]
  assert.equal(w.incidents[copyA], live.incA)
  const copies = await t.query(`select r.id, r.summary, r.details, r.verification_status, r.people_trapped_count, r.latitude, c.reporter_name, c.reporter_phone
    from public.sanket_reports r join public.sanket_report_contacts c on c.report_id = r.id where r.id = any($1) order by r.id`, [`{${copyA},${copyB}}`])
  for (const c of copies) {
    assert.match(c.summary, /^\[SIMULATED\] Copy of INC-/)
    assert.ok(!/roof|elderly|bridge/i.test(c.summary + c.details), 'no citizen text')
    assert.equal(c.reporter_name, 'Simulated reporter')
    assert.notEqual(c.reporter_phone, '+919811111111')
    assert.equal(c.verification_status, 'verified', 'verification state copied')
  }
  assert.equal(copies.find((c) => c.id === copyA).people_trapped_count, 5)
  const [order] = await t.query(`select * from public.sena_dispatch_orders where incident_id = $1 and status not in ('resolved','reassigned','cancelled')`, [copyA])
  assert.equal(order.unit_id, w.units[live.unitA], 'the same assignment, on the copies')
  const units = Object.fromEntries((await t.query('select id, status, simulation_run_id from public.sena_response_units where simulation_run_id = $1', [data.runId])).map((u) => [u.id, u]))
  assert.equal(units[w.units[live.resting]].status, 'rest')
  assert.equal(units[w.units[live.spare]].status, 'available')

  // The agents react to the copy only.
  await worker()
  const injected = w.injected.reportId
  const [inj] = await t.query('select latitude, urgency, verification_status, simulation_run_id from public.sanket_reports where id = $1', [injected])
  assert.equal(inj.urgency, 'critical')
  assert.equal(inj.simulation_run_id, data.runId)
  assert.ok(Math.abs(inj.latitude - 13.45) < 1e-6, 'about 2 km north of the chosen incident')
  const proposals = await t.query(`select action_type, status, simulated, simulation_run_id, args from public.agent_actions where target_id = $1 and agent = 'RAKSHA'`, [injected])
  assert.ok(proposals.length >= 1, 'RAKSHA responded to the new incident')
  assert.ok(proposals.every((p) => p.simulated && p.simulation_run_id === data.runId))
  const dispatch = proposals.find((p) => p.action_type === 'raksha.dispatch_unit')
  if (dispatch) assert.ok(Object.values(w.units).includes(dispatch.args.unitId), 'only a unit of this run is proposed')
  assert.deepEqual(await liveState(), before, 'nothing live changed: reports, orders, units, incidents, decisions, notifications')
})

test('a unit becoming unavailable: its copied team reports blocked, RAKSHA recommends, nothing is reassigned', async () => {
  const before = await liveState()
  const { data, error } = await whatif('unit_unavailable', { unitId: live.unitA })
  assert.equal(error, null, error?.message)
  const w = (await runNotes(data.runId)).notes.whatif
  assert.equal(w.injected.effect, 'blocked_on_order')
  const copyA = w.reports[live.a]
  assert.equal(w.injected.reportId, copyA)
  await worker()
  const review = await waiting(copyA, 'raksha.review_response')
  const reassign = await waiting(copyA, 'raksha.reassign_unit')
  assert.equal(review.length, 1, 'RAKSHA asks a person to review the response')
  assert.equal(reassign.length, 1, 'RAKSHA recommends a replacement')
  assert.equal(reassign[0].status, 'awaiting_approval', 'a person decides; never automatic')
  assert.ok(Object.values(w.units).includes(reassign[0].args.newUnitId), 'the replacement is a unit of this run')
  assert.notEqual(reassign[0].args.newUnitId, w.units[live.unitA])
  assert.equal(reassign[0].simulation_run_id, data.runId)
  const [order] = await t.query(`select unit_id, status from public.sena_dispatch_orders where id = $1`, [w.injected.orderId])
  assert.equal(order.unit_id, w.units[live.unitA], 'the copied order keeps its unit until someone approves')
  assert.deepEqual(await liveState(), before, 'the live order and unit are untouched')

  // A unit without an order is withdrawn instead (goes to rest in the copy only).
  const second = await whatif('unit_unavailable', { unitId: live.spare })
  assert.equal(second.error, null, second.error?.message)
  const w2 = (await runNotes(second.data.runId)).notes.whatif
  assert.equal(w2.injected.effect, 'withdrawn')
  assert.equal((await t.query('select status from public.sena_response_units where id = $1', [w2.injected.unitId]))[0].status, 'rest')
  assert.equal((await t.query('select status from public.sena_response_units where id = $1', [live.spare]))[0].status, 'available')
})

test('a contradicting report: NIRIKSHA sees the contradiction and does not merge it silently', async () => {
  await t.query(`select public.sim_end_run(id) from public.simulation_runs where status = 'running'`)
  const before = await liveState()
  const { data, error } = await whatif('contradicting_report', { incidentId: live.incA })
  assert.equal(error, null, error?.message)
  const w = (await runNotes(data.runId)).notes.whatif
  const copyA = w.reports[live.a]
  assert.equal(w.injected.contradicts, copyA)
  await worker()
  const cmp = (await t.query('select public.niriksha_compare_reports($1, $2) c', [w.injected.reportId, copyA]))[0].c
  assert.ok(cmp.conflicts.some((c) => c.severity === 'hard'), `a hard conflict is found: ${JSON.stringify(cmp.conflicts)}`)
  const silentlyMerged = (await t.query(
    `select 1 from public.niriksha_incident_reports m join public.niriksha_incident_reports p on p.incident_id = m.incident_id and p.report_id = $2
     where m.report_id = $1 and m.ended_at is null and p.ended_at is null and m.linked_by_kind = 'agent'`, [w.injected.reportId, copyA])).length > 0
  assert.equal(silentlyMerged, false, 'not linked automatically despite the same place')
  assert.deepEqual(await liveState(), before)
})

test('at most three what-if runs run at once; ending one frees a slot and rests its units', async () => {
  await t.query(`select public.sim_end_run(id) from public.simulation_runs where status = 'running'`)
  const ids = []
  for (let i = 0; i < 3; i++) ids.push((await whatif('unit_unavailable', { unitId: live.spare })).data.runId)
  assert.match((await whatif('unit_unavailable', { unitId: live.spare })).error?.message ?? '', /Three what-if runs/)
  await t.query('select public.sim_end_run($1)', [ids[0]])
  assert.equal((await runNotes(ids[0])).status, 'completed')
  assert.equal((await t.query(`select count(*)::int n from public.sena_response_units where simulation_run_id = $1 and status = 'available'`, [ids[0]]))[0].n, 0)
  assert.equal((await whatif('unit_unavailable', { unitId: live.spare })).error, null)
})

test('the agents API: what-if is admin only, refusals are explained, ending is audited', async () => {
  await t.query(`select public.sim_end_run(id) from public.simulation_runs where status = 'running'`)
  const { createAgentsHandler } = await import('../api/agents/index.ts')
  const { EventEmitter } = await import('node:events')
  const call = async (userId, role, body) => {
    const req = new EventEmitter()
    Object.assign(req, { method: 'POST', url: '/api/agents', headers: { host: 'abhedya.test' }, body })
    let raw = ''
    const res = { statusCode: 200, setHeader() {}, end(chunk) { if (chunk) raw += String(chunk) } }
    const serviceDb = { rpc: (name, args) => t.rpc(null, name, args, 'service_role') }
    await createAgentsHandler(async () => ({ userId, role, displayName: 'x', db: t.clientFor(userId), adminDb: serviceDb }))(req, res)
    return { status: res.statusCode, body: JSON.parse(raw || '{}') }
  }
  assert.equal((await call(helper, 'helper', { operation: 'whatif_start', kind: 'unit_unavailable', params: { unitId: live.spare } })).status, 403)
  const refused = await call(admin, 'admin', { operation: 'whatif_start', kind: 'unit_unavailable', params: { unitId: 'UNIT-NOPE' } })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /live response unit/)
  const started = await call(admin, 'admin', { operation: 'whatif_start', kind: 'new_critical_incident', params: { nearIncidentId: live.incB } })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  assert.equal(started.body.simulated, true)
  assert.equal(started.body.copied.incidents, 2)
  assert.equal((await call(helper, 'helper', { operation: 'whatif_end', runId: started.body.runId })).status, 403)
  const ended = await call(admin, 'admin', { operation: 'whatif_end', runId: started.body.runId })
  assert.equal(ended.status, 200)
  assert.equal(ended.body.alreadyEnded, false)
  assert.equal((await call(admin, 'admin', { operation: 'whatif_end', runId: started.body.runId })).body.alreadyEnded, true)
  const other = (await t.query(`select id from public.simulation_runs where not notes ? 'whatif' limit 1`))[0]
  if (other) assert.equal((await call(admin, 'admin', { operation: 'whatif_end', runId: other.id })).status, 409, 'only what-if runs')
  const audit = await t.query(`select action, actor_id from public.audit_records where entity_id = $1 order by id`, [started.body.runId])
  assert.deepEqual(audit.map((a) => a.action).sort(), ['simulation_started', 'whatif_ended', 'whatif_started'])
  assert.equal(audit.find((a) => a.action === 'whatif_ended').actor_id, admin)
})

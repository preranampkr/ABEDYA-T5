// Quiet areas (20270109000200_quiet_areas.sql): an area that was reporting goes silent while access
// or conditions get worse. Through the real path: citizen reports, the worker, the tick's scan, the
// executor and a person's approval. Silence alone must never flag, and nothing is ever dispatched.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { quietSignificance } from '../worker/agents/tatpar.ts'

let t
let officer
let asha
let ravi
let other
before(async () => {
  t = await createTestDb()
  officer = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  asha = await t.createUser({ displayName: 'Asha' })
  ravi = await t.createUser({ displayName: 'Ravi' })
  other = await t.createUser({ displayName: 'Other' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  await t.query(`update public.sena_response_units set status = 'rest'`)
  for (const [id, caps, lat] of [['BOAT-1', '{water_rescue,evacuation}', 13.52], ['TRUCK-1', '{debris_clearance}', 13.505]]) {
    await t.createUnit({ id, name: `Team ${id}` })
    await t.query(`update public.sena_response_units set capabilities = $2::text[], status = 'available',
      current_location = jsonb_build_object('latitude', $3::numeric, 'longitude', 74.7) where id = $1`, [id, caps, lat])
  }
})
after(async () => t?.db.close())

const agentDb = {
  async rpc(name, args) {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  },
}
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'quiet-worker', log: () => {} })
const scan = async () => agentDb.rpc('niriksha_scan_quiet_areas', { p_quiet_minutes: null })
let n = 0
const submit = async (who, { locality, lat, category = 'flooding', summary, details = summary, trapped, urgency = 'high' }) => {
  const { data, error } = await t.rpc(who, 'ops_submit_report', { p_idempotency_key: `quiet-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category, urgency, assistanceNeeds: category === 'flooding' ? ['rescue'] : [], summary, details,
    reportedImpacts: trapped === undefined ? undefined : { peopleTrapped: trapped },
    location: { label: locality, locality, taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: 74.7 },
    reporter: { name: 'R', phone: '+919800000092', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  await worker()
  return data.reportId
}
const minutesAgo = (ids, minutes) => t.query(`update public.sanket_reports set created_at = now() - make_interval(mins => $2) where id = any($1)`, [ids, minutes])
const actions = (type) => t.query(`select id, status, target_id, args, rationale from public.agent_actions where action_type = $1 order by created_at, id`, [type])
const areas = () => t.query(`select * from public.niriksha_quiet_areas order by id`)

test('a quiet area flows through all four agents; a person sends the check-in; nothing is dispatched', async () => {
  const a = await submit(asha, { locality: 'Kote', lat: 13.5, summary: 'Water rising fast at the Kote school, 6 people on the roof', trapped: 6 })
  const b = await submit(ravi, { locality: 'Kote', lat: 13.5004, summary: 'Six people on the Kote school roof, water still rising', trapped: 6 })
  const road = await submit(other, { locality: 'Kote bridge road', lat: 13.507, category: 'blocked_road', summary: 'Bridge road to Kote under water, cars cannot pass' })
  await minutesAgo([a, b], 95)
  await minutesAgo([road], 100)
  const ordersBefore = (await t.query(`select count(*)::int n from public.sena_dispatch_orders`))[0].n

  assert.deepEqual(await scan(), { ok: true, checked: 2, detected: 1, quietMinutes: 60 })
  await worker()
  assert.equal((await scan()).detected, 0, 'one flag per silence episode')

  const [area] = await areas()
  assert.equal(area.locality, 'Kote')
  assert.equal(area.latest_report_id, b)
  assert.equal(area.significance, 'high', '6 last known trapped (+3) and access blocked (+2)')
  assert.deepEqual(area.evidence.reportIds, [a, b])
  assert.equal(area.evidence.access[0].reportId, road)
  assert.ok(area.evidence.unknown.includes('whether people left the area or are cut off'))

  const [flag] = await actions('niriksha.flag_quiet_area')
  assert.equal(flag.status, 'executed')
  assert.match(flag.rationale, /Kote, Udupi went quiet\. Known: 2 reports .* none for 9\d min; still open: INC-\d+; last known: 6 people trapped; road reported blocked/)
  assert.match(flag.rationale, /Not known: whether people left the area or are cut off/)
  assert.match(flag.rationale, /an information gap, not a confirmed emergency/)
  assert.equal((await actions('tatpar.assess_quiet_area'))[0].status, 'executed')

  const [check] = await actions('raksha.suggest_area_check')
  assert.equal(check.status, 'escalated', 'review only')
  assert.equal(check.args.suggestedUnitId, 'BOAT-1', 'the team with water rescue, not the nearest truck')
  assert.match(check.rationale, /Review only: nothing is dispatched/)

  const [checkin] = await actions('sandesh.area_checkin')
  assert.equal(checkin.status, 'awaiting_approval', 'a person approves before anyone is asked')
  assert.equal((await t.query(`select count(*)::int n from public.niriksha_clarifications where quiet_area_id is not null`))[0].n, 0)
  const { data: approved } = await t.rpc(officer, 'ops_decide_action', { p_idempotency_key: 'quiet-approve-0001', p_action_id: checkin.id,
    p_decision: 'approve', p_reason: 'Ask them', p_dataset_mode: 'live_demo', p_args_patch: null })
  assert.equal(approved.ok, true, JSON.stringify(approved))

  const ashaQs = (await t.rpc(asha, 'companion_my_clarifications')).data
  assert.equal(ashaQs.length, 1)
  assert.equal(ashaQs[0].kind, 'checkin')
  assert.match(ashaQs[0].question, /Are you and the people with you safe right now\?/)
  assert.equal((await t.rpc(other, 'companion_my_clarifications')).data.length, 0, 'the road reporter is not in the area')
  const notes = await t.query(`select user_id from public.citizen_notifications where kind = 'clarification' and title = 'Are you safe?'`)
  assert.equal(notes.length, 2)

  assert.equal((await t.rpc(asha, 'companion_answer_clarification', { p_id: ashaQs[0].id, p_answer: 'no' })).data.ok, true)
  const [heard] = await areas()
  assert.equal(heard.status, 'heard_from')
  assert.match(heard.status_reason, /needs help/)
  const { data: answers } = await t.rpc(officer, 'niriksha_quiet_area_checkins', { p_area_id: area.id })
  assert.deepEqual(answers.map((x) => [x.reportId, x.answer]), [[a, 'no'], [b, null]], "Asha answered for her own report; Ravi has not answered")

  assert.equal((await t.query(`select count(*)::int n from public.sena_dispatch_orders`))[0].n, ordersBefore, 'nothing is dispatched')
  const trace = await t.query(`select event_type from public.agent_events where correlation_id = $1 and event_type like 'area.%' order by id`, [area.evidence.incidentId])
  assert.deepEqual(trace.map((e) => e.event_type), ['area.quiet_detected', 'area.quiet', 'area.assessed'], 'the flow is on the incident trace')

  const { data: closed } = await t.rpc(officer, 'niriksha_close_quiet_area', { p_area_id: area.id, p_reason: 'Boat team checked; family evacuated' })
  assert.equal(closed.ok, true)
  assert.equal((await t.rpc(asha, 'companion_answer_clarification', { p_id: ashaQs[0].id, p_answer: 'yes' })).data.code, 'closed')
})

test('silence alone, a last report saying all safe, a single report or a recent one never flag', async () => {
  // Silence alone: quiet, still open, but no risk and no blocked access.
  const s1 = await submit(asha, { locality: 'Hebri', lat: 14.0, summary: 'Water in the Hebri temple yard, 3 people stuck', trapped: 3 })
  const s2 = await submit(ravi, { locality: 'Hebri', lat: 14.0003, summary: 'Three people stuck at the Hebri temple yard', trapped: 3 })
  await minutesAgo([s1, s2], 120)
  // The last word says everyone is safe (a blocked road nearby would otherwise flag it).
  const f1 = await submit(asha, { locality: 'Kaup', lat: 14.5, summary: 'Kaup lighthouse lane flooded, 2 people stuck', trapped: 2 })
  const f2 = await submit(ravi, { locality: 'Kaup', lat: 14.5003, summary: 'Kaup lighthouse lane: everyone is safe now, they walked out' })
  const fr = await submit(other, { locality: 'Kaup beach road', lat: 14.505, category: 'blocked_road', summary: 'Kaup beach road closed by water' })
  await minutesAgo([f1, f2, fr], 120)
  // A single report, and an area whose last report is 20 minutes old.
  const one = await submit(asha, { locality: 'Hiriyadka', lat: 15.0, summary: 'Hiriyadka bus stand flooded, 4 people stuck', trapped: 4 })
  const r1 = await submit(asha, { locality: 'Padubidri', lat: 15.5, summary: 'Padubidri market flooded, 4 stuck', trapped: 4 })
  const r2 = await submit(ravi, { locality: 'Padubidri', lat: 15.5003, summary: 'Four stuck at Padubidri market', trapped: 4 })
  const rr = await submit(other, { locality: 'Padubidri highway', lat: 15.505, category: 'blocked_road', summary: 'Padubidri highway blocked' })
  await minutesAgo([one, rr], 120)
  await minutesAgo([r1], 60)
  await minutesAgo([r2], 20)

  const before = (await areas()).length
  await scan()
  await worker()
  assert.equal((await areas()).length, before, 'none of these is flagged')
  for (const id of [s2, f2, one, r2]) {
    assert.equal(await agentDb.rpc('niriksha_quiet_area_evidence', { p_report_id: id, p_quiet_minutes: 60 }), null, id)
  }
})

test('a new report from the area marks the flag heard from; staff-only access', async () => {
  const a = await submit(asha, { locality: 'Malpe', lat: 16.0, summary: 'Malpe harbour lane flooded, 5 people stuck', trapped: 5 })
  const b = await submit(ravi, { locality: 'Malpe', lat: 16.0003, summary: 'Five people stuck in Malpe harbour lane' , trapped: 5 })
  const road = await submit(other, { locality: 'Malpe road', lat: 16.006, category: 'blocked_road', summary: 'Malpe road under water' })
  await minutesAgo([a, b, road], 80)
  await scan()
  await worker()
  const area = (await areas()).find((x) => x.locality === 'Malpe')
  assert.ok(area, 'flagged')
  await submit(asha, { locality: 'Malpe', lat: 16.0002, summary: 'Malpe harbour lane: boat reached us, 2 still waiting', trapped: 2 })
  const after = (await areas()).find((x) => x.id === area.id)
  assert.equal(after.status, 'heard_from')
  assert.match(after.status_reason, /^New report SNK-/)

  const { error } = await t.rpc(asha, 'niriksha_close_quiet_area', { p_area_id: area.id, p_reason: 'citizen trying' })
  assert.match(error?.message ?? '', /helper access/)
  const grants = await t.query(`select has_table_privilege('anon', 'public.niriksha_quiet_areas', 'select') a,
    has_function_privilege('authenticated', 'public.niriksha_scan_quiet_areas(integer)', 'execute') s,
    has_function_privilege('authenticated', 'public.niriksha_quiet_area_evidence(text, integer)', 'execute') e`)
  assert.deepEqual(grants, [{ a: false, s: false, e: false }])
  const asRead = (who) => t.asRole('authenticated', who, async (tx) => (await tx.query('select id from public.niriksha_quiet_areas')).rows)
  assert.deepEqual(await asRead(asha), [], 'citizens cannot read flags')
  assert.ok((await asRead(officer)).length >= 1, 'staff can')
})

test('significance rules', () => {
  const base = { lastKnownTrapped: null, risk: null, access: [], quietMinutes: 60 }
  assert.equal(quietSignificance({ ...base, risk: { level: 'moderate' } }).significance, 'low')
  assert.equal(quietSignificance({ ...base, lastKnownTrapped: 2, risk: { level: 'moderate' } }).significance, 'moderate')
  assert.equal(quietSignificance({ ...base, lastKnownTrapped: 6, access: [{}] }).significance, 'high')
  assert.equal(quietSignificance({ ...base, lastKnownTrapped: 1, risk: { level: 'high' }, quietMinutes: 130 }).significance, 'high')
})

test('the quiet-area wait is an audited administrator setting between 5 and 240 minutes', async () => {
  const helper = await t.createUser({ role: 'helper', displayName: 'Helper' })
  const set = async (who, minutes, reason = 'Filming the demo') => (await t.rpc(who, 'set_quiet_area_wait', { p_minutes: minutes, p_reason: reason })).data
  assert.equal((await set(helper, 5)).code, 'forbidden')
  assert.equal((await set(asha, 5)).code, 'forbidden')
  assert.equal((await set(officer, 4)).code, 'invalid_input')
  assert.equal((await set(officer, 241)).code, 'invalid_input')
  assert.equal((await set(officer, 5, 'x')).code, 'invalid_input')
  assert.deepEqual(await set(officer, 5), { ok: true, quietMinutes: 5, previous: 60 })
  const [policy] = await t.query(`select mode_real, guards from public.execution_policies where action_type = 'niriksha.flag_quiet_area'`)
  assert.deepEqual([policy.mode_real, policy.guards.quiet_minutes], ['automatic', 5], 'only the wait changes')
  const [audit] = await t.query(`select changed_fields from public.audit_records where action = 'quiet_area_wait_changed' order by created_at desc limit 1`)
  assert.deepEqual(audit.changed_fields, { from: 60, to: 5, reason: 'Filming the demo' })
  assert.equal((await scan()).quietMinutes, 5, 'the scan uses the new wait')

  // With a 5-minute wait, an area silent for 10 minutes is flagged.
  const a = await submit(asha, { locality: 'Ambalpady', lat: 17.0, summary: 'Ambalpady temple lane flooded, 3 people stuck', trapped: 3 })
  const b = await submit(ravi, { locality: 'Ambalpady', lat: 17.0003, summary: 'Three people stuck in Ambalpady temple lane', trapped: 3 })
  const road = await submit(other, { locality: 'Ambalpady main road', lat: 17.006, category: 'blocked_road', summary: 'Ambalpady main road under water' })
  await minutesAgo([a, b, road], 10)
  assert.equal((await scan()).detected, 1)
  await worker()
  assert.ok((await areas()).some((x) => x.locality === 'Ambalpady'))
  assert.deepEqual(await set(officer, 60, 'Filming done'), { ok: true, quietMinutes: 60, previous: 5 })
})

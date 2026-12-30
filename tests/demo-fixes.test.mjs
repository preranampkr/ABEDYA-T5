// The live demo of 2026-12-21 (SNK-0063 to SNK-0070), replayed: one team offered to several
// incidents, trapped people described only in words, and one place spelled two ways (20270107000100).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { explainUnits, nextSteps, rankUnits } from '../packages/raksha-rules/index.ts'

let t
let admin
let citizen
before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  citizen = await t.createUser({ displayName: 'Citizen' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  await t.query(`update public.sena_response_units set status = 'rest'`)
  for (const [id, lat] of [['T-NEAR', 13.36], ['T-MID', 13.40], ['T-FAR', 13.50]]) {
    await t.createUnit({ id, name: `Rescue ${id}` })
    await t.query(`update public.sena_response_units set capabilities = '{water_rescue,evacuation}', status = 'available',
      current_location = jsonb_build_object('latitude', $2::numeric, 'longitude', 74.76) where id = $1`, [id, lat])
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'demo-worker', log: () => {} })
let n = 0
const key = (label) => `demo-${label}-${String(++n).padStart(6, '0')}`
const submit = async (summary, { locality = 'Brahamavara', lat = null, lng = null, urgency = 'medium', impacts } = {}) => {
  const { data, error } = await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: key('report'), p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: 'flooding', urgency, assistanceNeeds: ['rescue'], summary, details: summary, reportedImpacts: impacts,
    location: { label: locality, locality, taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: lng }, reporter: { name: 'R', phone: '+919800000077', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  return data.reportId
}
const actions = (type, target) => t.query(`select id, status, args, rationale from public.agent_actions where action_type = $1 and target_id = $2 order by created_at, id`, [type, target])
const approve = async (id) => (await t.rpc(admin, 'ops_decide_action', { p_idempotency_key: key('approve'), p_action_id: id, p_decision: 'approve',
  p_reason: 'Checked by the duty officer', p_dataset_mode: 'live_demo', p_args_patch: null })).data
/** Submits a report far from the others and approves it as genuine, so RAKSHA proposes a team. */
const verified = async (summary, options) => {
  const id = await submit(summary, options)
  await worker()
  const [verify] = await actions('tatpar.verify_incident', id)
  assert.equal((await approve(verify.id)).ok, true)
  await worker()
  return id
}
const proposals = (id) => actions('raksha.dispatch_unit', id)

test('a team in a waiting proposal is not offered to an equally urgent incident, but a more urgent one may have it', async () => {
  const a = await verified('Lane flooded near the mill', { locality: 'Alpha 1', lat: 13.361, lng: 74.76 })
  const [pa] = await proposals(a)
  assert.equal(pa.args.unitId, 'T-NEAR')
  assert.equal(pa.status, 'awaiting_approval')

  const b = await verified('Yard flooded beside the temple', { locality: 'Beta 2', lat: 13.33, lng: 74.76 })
  const [pb] = await proposals(b)
  assert.equal(pb.args.unitId, 'T-MID', 'the next team, not the one already offered')

  // More urgent: may take a contested team only when no equally capable team is free.
  await t.query(`update public.sena_response_units set status = 'rest' where id = 'T-FAR'`)
  const c = await verified('Water at the windows of the hostel', { locality: 'Gamma 3', lat: 13.30, lng: 74.76, urgency: 'critical', impacts: { peopleTrapped: 4 } })
  const [pc] = await proposals(c)
  assert.equal(pc.args.unitId, 'T-NEAR')
  assert.match(pc.rationale, new RegExp(`Also proposed for ${a}, which is less urgent`))

  // Nobody left for an equally urgent one: a person is told why, not handed a doomed proposal.
  const d = await verified('Shed flooded by the canal', { locality: 'Delta 4', lat: 13.27, lng: 74.76 })
  assert.equal((await proposals(d)).length, 0)
  const [none] = await actions('raksha.no_suitable_unit', d)
  assert.ok(none.args.considered.some((u) => u.reasons.some((r) => r.startsWith('proposed for'))), JSON.stringify(none.args.considered))

  // The urgent case takes the team; approving the first one is refused, and RAKSHA looks again.
  await t.query(`update public.sena_response_units set status = 'available' where id = 'T-FAR'`)
  assert.equal((await approve(pc.id)).ok, true)
  const refused = await approve(pa.id)
  assert.equal(refused.ok, false)
  assert.equal(refused.replanned, true, JSON.stringify(refused))
  assert.match(refused.message, /nothing was dispatched/)
  await worker()
  const again = await proposals(a)
  assert.equal(again.length, 2)
  assert.equal(again[0].status, 'failed')
  assert.equal(again[1].args.unitId, 'T-FAR', 'T-MID is held for B')
  assert.equal(again[1].status, 'awaiting_approval', 'the new proposal still needs a person')
  assert.equal((await approve(again[1].id)).ok, true)
  assert.equal((await approve(pb.id)).ok, true)
  const orders = await t.query(`select unit_id, count(*)::int n from public.sena_dispatch_orders where status = 'dispatched' group by 1`)
  assert.deepEqual(orders.map((o) => o.n), [1, 1, 1], 'every team has exactly one order')
})

test('a rejected proposal releases its team and does not re-plan', async () => {
  await t.query(`update public.sena_response_units set status = 'rest' where status = 'available'`)
  await t.createUnit({ id: 'T-NEW', name: 'Rescue T-NEW' })
  await t.query(`update public.sena_response_units set capabilities = '{water_rescue,evacuation}', status = 'available' where id = 'T-NEW'`)
  const e = await verified('Garage flooded', { locality: 'Epsilon 5', lat: 13.20, lng: 74.76 })
  const [pe] = await proposals(e)
  assert.equal(pe.args.unitId, 'T-NEW')
  await t.rpc(admin, 'ops_decide_action', { p_idempotency_key: key('reject'), p_action_id: pe.id, p_decision: 'reject', p_reason: 'Not needed any more', p_dataset_mode: 'live_demo', p_args_patch: null })
  await worker()
  assert.equal((await proposals(e)).length, 1)
  const f = await verified('Cellar flooded', { locality: 'Zeta 6', lat: 13.15, lng: 74.76 })
  assert.equal((await proposals(f))[0].args.unitId, 'T-NEW')
})

test('a leftover test proposal never keeps a real team from a live incident', async () => {
  await t.query(`update public.sena_response_units set status = 'rest' where status = 'available'`)
  await t.createUnit({ id: 'T-REAL', name: 'Rescue T-REAL' })
  await t.query(`update public.sena_response_units set capabilities = '{water_rescue,evacuation}', status = 'available' where id = 'T-REAL'`)
  const old = await verified('Boat shed flooded', { locality: 'Eta 11', lat: 13.10, lng: 74.76 })
  assert.equal((await proposals(old))[0].args.unitId, 'T-REAL')
  const holds = async (id) => (await t.query('select unit_id, blocks from public.agent_unit_holds($1)', [id])).filter((h) => h.unit_id === 'T-REAL')
  const live = await submit('Store room flooded', { locality: 'Theta 12', lat: 13.05, lng: 74.76 })
  assert.equal((await holds(live)).length, 1, 'held while both are live')
  await t.query(`update public.sanket_reports set summary = '[STAGING TEST] ' || summary where id = $1`, [old])
  assert.equal((await holds(live)).length, 0, 'a test record holds nothing for a live incident')
})

test('unit ranking and explanations', () => {
  const u = (id, extra) => ({ id, name: id, agency: 'x', capabilities: ['water_rescue'], personnelCount: 5, distanceKm: 1, ...extra })
  assert.deepEqual(rankUnits([u('A', { contestedBy: 'SNK-1' }), u('B', { distanceKm: 9 })], ['water_rescue']).map((x) => x.id), ['B', 'A'])
  const considered = explainUnits([u('A', { status: 'available', assignedIncidentId: null, proposedFor: 'SNK-1' })], ['water_rescue'])
  assert.match(considered[0].reasons[0], /proposed for SNK-1, waiting for a decision/)
  assert.match(nextSteps(considered, ['water_rescue'])[0], /Decide A's waiting proposal first/)
})

const read = async (text) => (await t.query(`select public.medha_people_in_text($1, null) as r`, [text]))[0].r

test('people at risk are read from the words, and denials are not', async () => {
  for (const [text, trapped, vulnerable, injured] of [
    ['URGENT. Three people are stuck inside a house because of flooding. One is an elderly woman."', true, true, false],
    ["My neighbour's family is trapped on the ground floor. Please send help.", true, false, false],
    ['We have three family members here and cannot get outside.', true, false, false],
    ['We can’t get out', true, false, false],
    ['Family of five stranded on roof as river overflows', true, false, false],
    ['Two people in a car are stuck in the underpass', true, false, false],
    ['They have not been rescued yet, still trapped', true, false, false],
    ['A few vehicles are stuck on either side, and people are unable to cross safely. No injuries reported.', false, false, false],
    ['No one is trapped', false, false, false],
    ['People are not trapped, only the road is wet', false, false, false],
    ['The family was rescued, they were stuck for an hour', false, false, false],
    ['Pregnant woman bleeding', false, true, true],
    ['Man not breathing', false, false, true],
    ['No one is seriously injured', false, false, false],
    ['No children here. Water in the field', false, false, false],
    ['The main road is completely underwater. Vehicles cannot pass through.', false, false, false],
  ]) {
    const r = await read(text)
    assert.deepEqual([!!r.trapped, !!r.vulnerable, !!r.injured], [trapped, vulnerable, injured], `${text} -> ${JSON.stringify(r)}`)
  }
})

test('the demo report is no longer low, the phrase is quoted, and an entered number wins', async () => {
  const text = 'URGENT. Three people are stuck inside a house because of flooding. One is an elderly woman.'
  const calc = async (id) => (await t.query('select public.medha_calculate_priority($1) as a', [id]))[0].a
  const a = await calc(await submit(text, { locality: 'Eta 7', lat: 13.0, lng: 74.8 }))
  assert.equal(a.algorithmVersion, 'medha-rules-v6')
  assert.equal(a.score, 12, 'medha-rules-v5: one point less from reporter urgency than v4 (13)')
  assert.equal(a.priority, 'high')
  assert.match(a.factors.find((f) => f.key === 'trapped-text').explanation, /people are stuck.*No number was entered/)
  assert.ok(a.unknownFactors.includes('People trapped'), 'the count is still unknown')
  const b = await calc(await submit(text, { locality: 'Theta 8', lat: 12.9, lng: 74.8, impacts: { peopleTrapped: 3 } }))
  assert.equal(b.factors.filter((f) => /trapped/.test(f.key)).length, 1, 'never counted twice')
  const zero = await calc(await submit(text, { locality: 'Iota 9', lat: 12.8, lng: 74.8, impacts: { peopleTrapped: 0 } }))
  assert.equal(zero.factors.some((f) => f.key === 'trapped-text'), false)
})

test('spelling variants are one place; different places stay apart', async () => {
  const same = async (x, y) => (await t.query('select public.niriksha_place_key($1) = public.niriksha_place_key($2) as s', [x, y]))[0].s
  for (const [x, y] of [['Brahmavar', 'Brahamavara'], ['Brahmavar', ' bramhavar '], ['Kundapura', 'Coondapoor'], ['Udupi', 'Udipi'], ['Kaup', 'Kapu'], ['Santhekatte', 'Santekatte']]) assert.equal(await same(x, y), true, `${x} = ${y}`)
  for (const [x, y] of [['Malpe', 'Manipal'], ['Handadi', 'Kokkarne'], ['Hebri', 'Hiriadka'], ['Ward 1', 'Ward 2'], ['Karkala', 'Kundapura'], ['ಉಡುಪಿ', 'ಮಲ್ಪೆ'], ['Kota', 'Katte']]) assert.equal(await same(x, y), false, `${x} / ${y}`)
})

test('a repeat report with the other spelling goes to a person, never linked on its own', async () => {
  const text = 'The main road near the bus stand is completely underwater. Vehicles cannot pass through'
  const first = await submit(text, { locality: 'Brahamavara', lat: 13.35, lng: 74.7626 })
  await worker()
  const second = await submit(text, { locality: 'Brahmavar', urgency: 'low' })
  await worker()
  const third = await submit('Same house mentioned earlier. Rescue has not arrived yet. Water is rising.', { locality: 'Brahmavar' })
  await worker()
  const [plan2] = await actions('niriksha.consolidate_report', second)
  assert.equal(plan2.args.decision, 'review')
  assert.ok(plan2.args.candidates.some((c) => c.matchedReportId === first))
  assert.match(JSON.stringify(plan2.args.candidates), /same locality Brahmavar \(also written Brahamavara\)/)
  const [plan3] = await actions('niriksha.consolidate_report', third)
  assert.equal(plan3.args.decision, 'review')
})

test('the new helper functions are not callable from the browser', async () => {
  for (const [fn, args] of [['agent_unit_holds', { p_report_id: 'x' }], ['medha_people_in_text', { p_summary: 'x', p_details: 'x' }], ['niriksha_place_key', { p_name: 'x' }]]) {
    assert.ok((await t.rpc(citizen, fn, args)).error, fn)
  }
})

// A caller who chose "Waterlogging", then "Medical" for the same shop as the water rose
// (SNK-0073, SNK-0074 while filming on 2026-12-21). 20270108000100_niriksha_cross_type_review.sql
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let citizen
before(async () => {
  t = await createTestDb()
  citizen = await t.createUser({ displayName: 'Citizen' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'cross-type-worker', log: () => {} })
let n = 0
const submit = async (category, summary, details, { locality = 'Koteshwara', lat = null, lng = null, needs = ['rescue'] } = {}) => {
  const { data, error } = await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: `cross-type-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category, urgency: 'high', assistanceNeeds: needs, summary, details,
    location: { label: locality, locality, taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: lng }, reporter: { name: 'R', phone: '+919800000078', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  await worker()
  return data.reportId
}
const incidentOf = async (id) => (await t.query(`select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null`, [id]))[0]?.incident_id
const candidates = (id) => t.query(`select band, decision, incident_id, reasons from public.niriksha_match_candidates where report_id = $1`, [id])

test('the same shop reported as waterlogging, then medical, goes to a person to compare and is never linked', async () => {
  const a = await submit('waterlogging', 'Water is entering a shop near fish market.', 'Two workers are moving the stock. Water is ankle deep. Nobody is injured.', { needs: ['evacuation'] })
  const b = await submit('medical_assistance', 'Two workers trapped in the shop near fish market.', 'Water is now chest deep. One worker is injured and bleeding.', { needs: ['rescue', 'medical'] })
  assert.notEqual(await incidentOf(b), await incidentOf(a), 'a different problem type is never linked automatically')
  const [c] = await candidates(b)
  assert.equal(c?.band, 'review')
  assert.equal(c.decision, 'pending')
  assert.equal(c.incident_id, await incidentOf(a))
  assert.ok(c.reasons.some((r) => r.startsWith('different problem type, but the same place')), JSON.stringify(c.reasons))
})

test('with coordinates, a different problem type next door is compared too, but only with shared details', async () => {
  const a = await submit('flooding', 'Bus stuck at the temple bridge', 'Blue bus with passengers near the temple bridge', { locality: 'Saligrama', lat: 13.5, lng: 74.7 })
  const b = await submit('medical_assistance', 'Passenger fainted in the blue bus at the temple bridge', 'Needs a doctor', { locality: 'Saligrama', lat: 13.5005, lng: 74.7 })
  assert.equal((await candidates(b))[0]?.band, 'review')
  assert.notEqual(await incidentOf(b), await incidentOf(a))
  const other = await submit('food_water', 'Families at the school need drinking water', 'Ten families sheltering', { locality: 'Saligrama', lat: 13.5005, lng: 74.7005 })
  assert.equal((await candidates(other)).some((x) => x.band === 'review'), false, 'nothing in common: not a review')
})

test('a different place, or more than six hours apart, is not flagged', async () => {
  const a = await submit('waterlogging', 'Water entering the bakery near the clock tower', 'Workers moving flour sacks at the bakery', { locality: 'Kundapura' })
  const b = await submit('medical_assistance', 'Worker hurt at the bakery near the clock tower', 'Bleeding at the bakery', { locality: 'Byndoor' })
  assert.deepEqual(await candidates(b), [])
  await t.query(`update public.sanket_reports set created_at = created_at - interval '7 hours' where id = $1`, [a])
  const c = await submit('medical_assistance', 'Worker hurt at the bakery near the clock tower', 'Bleeding at the bakery', { locality: 'Kundapura' })
  assert.equal((await candidates(c)).some((x) => x.band === 'review'), false)
})

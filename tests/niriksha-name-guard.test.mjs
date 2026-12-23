// 20270109000100_niriksha_name_guard.sql: reports that name different people or places are never
// merged on their own; far-apart pairs that name different things do not become officer reviews.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let citizen
before(async () => {
  t = await createTestDb()
  citizen = await t.createUser({ displayName: 'Citizen' })
})
after(async () => t?.db.close())

let n = 0
const submit = async (summary, details, lat) => {
  const { data, error } = await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: `names-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary, details, reportedImpacts: { peopleTrapped: 3 },
    location: { label: 'Ward', locality: 'Ward 1', taluk: 'Udupi', district: 'Udupi', latitude: lat, longitude: 74.7 },
    reporter: { name: 'R', phone: '+919800000091', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  return data.reportId
}
const score = async (a, b) => (await t.query(`select public.niriksha_score_pair($1, $2) s`, [a, b]))[0].s
const names = async (text) => (await t.query(`select public.niriksha_proper_names($1) n`, [text]))[0].n

test('names are capitalised words inside a sentence, without common words', async () => {
  assert.deepEqual(await names('Family trapped near the Kamath house. Water at the Temple. Help!'), ['kamath'])
  assert.deepEqual(await names('Kamath family on the roof'), [], 'the first word of a sentence is not taken as a name')
  assert.deepEqual(await names('ಮನೆಯ ಮೇಲೆ ಮೂರು ಜನ'), [], 'Kannada script has no capitals')
})

test('the same sentence about two different families is held for a person; the same family still links', async () => {
  const a = await submit('Family of 3 trapped on the roof near the Kamath temple tank', 'Water rising beside the Kamath house, green gate.', 13.30)
  const b = await submit('Family of 3 trapped on the roof near the Rao temple tank', 'Water rising beside the Rao house, green gate.', 13.3072)
  const diff = await score(b, a)
  assert.equal(diff.band, 'review')
  assert.ok(diff.reasons.some((r) => r.startsWith('different names (rao / kamath)')), JSON.stringify(diff.reasons))

  const c = await submit('Family of 3 stuck on the roof at the Kamath temple tank', 'Green gate of the Kamath house, water rising.', 13.3004)
  assert.equal((await score(c, a)).band, 'link')
})

test('far apart and naming different things: possibly related, not a decision for the officer', async () => {
  const a = await submit('Family of 3 trapped on the roof near the Shenoy rice mill', 'Water rising beside the Shenoy mill gate.', 14.00)
  const b = await submit('Family of 3 trapped on the roof near the Prabhu rice mill', 'Water rising beside the Prabhu mill gate.', 14.016)
  const s = await score(b, a)
  assert.equal(s.band, 'possibly_related', JSON.stringify(s.reasons))
  const unnamed = await submit('Family of 3 trapped on the roof near the rice mill', 'Water rising beside the mill gate.', 14.032)
  assert.equal((await score(unnamed, b)).band, 'review', 'without names to tell them apart, a person still decides')
})

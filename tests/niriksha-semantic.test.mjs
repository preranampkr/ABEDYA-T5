// NIRIKSHA semantic rules (20270102000500): domain vocabulary and stems, two specific details
// required for an automatic link, free-text contradictions, explicit relationships, and the
// labelled evaluation set as a regression guard.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { evaluate } from '../scripts/niriksha-eval.mjs'

let t
let a1
let a2

const tokens = async (text) => (await t.query('select public.niriksha_tokens($1) as t', [text]))[0].t.sort()
let place = 0
async function pair(a, b, { km = 0.1 } = {}) {
  place += 1
  const loc = (d) => ({ label: 'x', locality: `Sem ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 10.5 + place * 0.5 + d / 111, longitude: 77.1 })
  const ra = await t.createReport(a1, { summary: a.summary, details: a.details ?? 'Water at the door.', location: loc(0), reportedImpacts: { peopleTrapped: a.trapped ?? null, reportedInjuries: a.injured ?? null } })
  const rb = await t.createReport(a2, { summary: b.summary, details: b.details ?? 'Water at the door.', location: loc(km), reportedImpacts: { peopleTrapped: b.trapped ?? null, reportedInjuries: b.injured ?? null } })
  return [ra, rb]
}
const rel = async (a, b) => (await t.query('select public.niriksha_relationship($1, $2) as r', [a, b]))[0].r
const compare = async (a, b) => (await t.query('select public.niriksha_compare_reports($1, $2) as c', [a, b]))[0].c

before(async () => {
  t = await createTestDb()
  a1 = await t.createUser({ role: 'victim', displayName: 'Reporter A' })
  a2 = await t.createUser({ role: 'victim', displayName: 'Reporter B' })
})
after(async () => t?.db.close())

test('local and domain words map to one meaning; generic words stay non-evidence after stemming', async () => {
  assert.deepEqual(await tokens('Kota devasthana pond'), ['kota', 'tank', 'temple'])
  assert.deepEqual(await tokens('Kota temple tanks'), ['kota', 'tank', 'temple'])
  assert.deepEqual(await tokens('kids at the bus stop, grandmother upstairs'), ['busstand', 'child', 'elderly', 'upperfloor'])
  assert.deepEqual(await tokens('Flood water rising, people stuck, simulated, please help urgently'), [], 'nothing generic survives, even stemmed')
  assert.deepEqual(await tokens('Submerged and inundated, stranded'), [], 'synonyms of generic words are generic too')
})

test('two vague reports close together are never linked automatically', async () => {
  const [a, b] = await pair({ summary: 'Help needed, water rising' }, { summary: 'Water rising near the road' }, { km: 0.5 })
  const [{ s }] = await t.query('select public.niriksha_score_pair($1, $2) as s', [a, b])
  assert.notEqual(s.band, 'link')
  const r = await rel(a, b)
  assert.equal(r.relationship, 'insufficient_evidence')
})

test('relationships: corroborating, contradicting, unrelated, with reasons', async () => {
  let [a, b] = await pair({ summary: 'Elderly couple stuck near Kota temple tank', trapped: 2 }, { summary: 'Two old people by the Kota devasthana pond', trapped: 2 })
  let r = await rel(a, b)
  assert.equal(r.relationship, 'corroborating')
  assert.match(r.why, /specific details in common/)

  ;[a, b] = await pair({ summary: 'Family trapped at Gangolli jetty', trapped: 4 }, { summary: 'Family at Gangolli jetty', details: 'Nobody is trapped, all evacuated.', trapped: 0 })
  r = await rel(a, b)
  assert.equal(r.relationship, 'contradicting')
  assert.ok(r.conflicts.some((c) => c.severity === 'hard'))

  ;[a, b] = await pair({ summary: 'Water in the Kemmannu hospital basement', details: 'Generator room flooding.', trapped: 0 }, { summary: 'Family stuck at Kemmannu bus stand', details: 'Three people on the shelter roof.', trapped: 3 }, { km: 0.6 })
  r = await rel(a, b)
  assert.equal(r.relationship, 'unrelated', 'different emergencies nearby are not "contradicting"')
})

test('free-text contradictions: water depth, injuries and building state', async () => {
  let [a, b] = await pair({ summary: 'Houses at Thekkatte', details: 'Water neck-deep inside.' }, { summary: 'Houses at Thekkatte', details: 'Water only knee-deep.' })
  let c = await compare(a, b)
  assert.ok(c.conflicts.some((x) => x.field === 'water level' && /neck-deep.*knee-deep/.test(x.statement)))
  ;[a, b] = await pair({ summary: 'Bus near Uppinakudru', details: 'Nobody is injured.' }, { summary: 'Bus near Uppinakudru', details: 'Two passengers injured and bleeding.' })
  c = await compare(a, b)
  assert.ok(c.conflicts.some((x) => x.field === 'injured people'))
  ;[a, b] = await pair({ summary: 'Hostel at Moodbidri', details: 'The building is safe.' }, { summary: 'Hostel at Moodbidri', details: 'A wall has collapsed.' })
  c = await compare(a, b)
  assert.ok(c.conflicts.some((x) => x.field === 'structure'))
  ;[a, b] = await pair({ summary: 'Houses at Kodi', details: 'Water waist-deep.' }, { summary: 'Houses at Kodi', details: 'Water chest-deep.' })
  assert.ok(!(await compare(a, b)).conflicts.some((x) => x.field === 'water level'), 'one level apart is not a disagreement')
})

test('the labelled evaluation set: every link correct, no false links, every contradiction held', async () => {
  const result = await evaluate('v2')
  assert.equal(result.autoLink.precision, 1, `false links: ${result.falseLinks}`)
  assert.deepEqual(result.falseLinks, [])
  assert.ok(result.autoLink.recall >= 0.9, `recall ${result.autoLink.recall}`)
  assert.equal(result.contradictionsHeld, '4/4')
  assert.equal(result.rows.filter((r) => r.label === 'unrelated' && r.relationship !== 'unrelated').length, 0)
})

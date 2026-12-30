// TATPAR life-safety floors (medha-rules-v5, 20270115000100): facts that set a minimum priority,
// quoted; look-alikes that must not count; Kannada phrases one by one; floors from linked reports.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t, victim
before(async () => {
  t = await createTestDb()
  victim = await t.createUser()
})
after(async () => t?.db.close())

let n = 0
async function report(summary, details = null, extra = {}) {
  n += 1
  return t.createReport(victim, {
    reportType: 'incident', urgency: 'low', assistanceNeeds: [], summary, details: details ?? 'Reported from the area.',
    location: { label: 'Test', locality: `Floor ${n}`, taluk: 'Test', district: 'Udupi', latitude: 11 + n * 0.3, longitude: 76.4 },
    ...extra,
  })
}
const floor = async (id) => (await t.query('select public.medha_life_floor($1) as f', [id]))[0].f
const calc = async (id) => (await t.query('select public.medha_calculate_priority($1) as a', [id]))[0].a

const CRITICAL = [
  ['Two people stuck inside, water at chest level', null],
  ['Child fell into the river', null],
  ['Man swept away by the current near the ferry', null],
  ['Boat capsized near the river mouth', null],
  ['Landslide, people buried', null],
  ['My father is unconscious', null],
  ['Boy pulled from the stream, not breathing', null],
  ['Live wire in the water and people walking through it', null],
  ['Mane olage jana sikkikondiddare, neeru jaasti aagtide', null],
  ['ಮನೆಯೊಳಗೆ ಜನ ಸಿಕ್ಕಿಕೊಂಡಿದ್ದಾರೆ, ನೀರು ಏರುತ್ತಿದೆ', null],
  ['Hudga holeyalli kochkondu hoda', null],
  ['ಹುಡುಗ ನೀರಿನಲ್ಲಿ ಕೊಚ್ಚಿಹೋದ', null],
]
const HIGH = [
  ['Grandmother alone at home, water entering', null],
  ['Fractured leg, the road is flooded', null],
  ['Woman in labour, village cut off', null],
  ['Dialysis patient cannot reach the hospital', null],
  ['Old man on oxygen, power gone', null],
  ['Diabetic man has run out of insulin', null],
  ['Ajji ge husharilla, daari illa', null],
  ['Family stuck on the first floor', 'The stairs are under water.'],
]
const NONE = [
  ['We are trapped in traffic, water rising on the highway', 'just slow'],
  ['Oxygen cylinder delivered to the hospital', 'Thanks to the volunteers.'],
  ['Bridge washed away near the temple', 'Use the other road.'],
  ['No one is trapped, water rising slowly in the field', null],
  ['All of us are safe upstairs, grandmother is with us', 'House flooded downstairs.'],
  ['Kudiyoke neeru beku, 10 jana iddeve', 'Ella safe aagi iddeve.'],
  ['Road alli swalpa neeru nintide', null],
  ['The theatre roof leaks in the rain', null],
]

test('facts that threaten life now set a critical floor, quoting the words', async () => {
  for (const [s, d] of CRITICAL) {
    const f = await floor(await report(s, d))
    assert.equal(f.level, 'critical', `${s}: ${JSON.stringify(f)}`)
    assert.ok(f.reasons.length > 0 && f.reasons.every((r) => r.includes('"') || /reported trapped/.test(r)), `${s}: the reason quotes the report`)
  }
})

test('likely threats to life within hours set a high floor', async () => {
  for (const [s, d] of HIGH) {
    const f = await floor(await report(s, d))
    assert.equal(f.level, 'high', `${s}: ${JSON.stringify(f)}`)
  }
})

test('look-alikes and safe reports set no floor', async () => {
  for (const [s, d] of NONE) {
    const f = await floor(await report(s, d))
    assert.equal(f.level, null, `${s}: ${JSON.stringify(f)}`)
  }
})

test('a floor raises the level, is explained, and never lowers it', async () => {
  const low = await report('Child fell into the river', null, { urgency: 'low' })
  const a = await calc(low)
  assert.equal(a.algorithmVersion, 'medha-rules-v5')
  assert.equal(a.priority, 'critical')
  const f = a.factors.find((x) => x.key === 'life-safety-floor')
  assert.equal(f.points, 0, 'the floor adds no points; the score stays as it was')
  assert.match(f.explanation, /^Raised from low \(score \d+\) to critical because the report says: "fell into the river" \(in the water\)/)
  assert.match(f.explanation, /never lowers a priority; a person can still override it/)

  // Points already at critical: no floor factor, nothing lowered.
  const strong = await report('Family trapped on the roof, water rising', 'Four of us.', {
    reportType: 'sos', urgency: 'critical', assistanceNeeds: ['rescue', 'medical'], reportedImpacts: { peopleTrapped: 20, reportedInjuries: 2 } })
  const b = await calc(strong)
  assert.equal(b.priority, 'critical')
  assert.ok(!b.factors.some((x) => x.key === 'life-safety-floor'))
})

test('more people trapped means more points', async () => {
  const points = async (count) => (await calc(await report('People trapped', null, { reportedImpacts: { peopleTrapped: count } })))
    .factors.find((x) => x.key === 'trapped').points
  assert.deepEqual([await points(1), await points(3), await points(5), await points(40)], [5, 6, 7, 9])
})

test('a floor from a linked report in the same incident applies, naming the report', async () => {
  const lat = 15.5
  const at = (dLat) => ({ label: 'Canal road', locality: 'Linked floor', taluk: 'Test', district: 'Udupi', latitude: lat + dLat, longitude: 76.4, source: 'device' })
  const a = await t.createReport(victim, { reportType: 'sos', urgency: 'high', assistanceNeeds: ['rescue'], summary: 'Six of us on the terrace of the Shetty house, water rising',
    details: 'Canal road. Please send a boat.', reportedImpacts: { peopleTrapped: 6 }, location: at(0) })
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [a])
  assert.equal(r.ok, true, JSON.stringify(r))
  const b = await t.createReport(victim, { reportType: 'incident', urgency: 'medium', assistanceNeeds: [], summary: 'Water around the Shetty house on the canal road',
    details: 'I can see people on the terrace.', location: at(0.0002) })
  const [{ inc }] = await t.query('select incident_id as inc from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [a])
  const [{ l }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'link', $2) as l`, [b, inc])
  assert.equal(l.ok, true, JSON.stringify(l))
  const c = await calc(b)
  assert.equal(c.priority, 'critical')
  const f = c.factors.find((x) => x.key === 'life-safety-floor')
  assert.equal(f.source, 'linked_reports')
  assert.match(f.explanation, new RegExp(`linked report ${a} says: 6 people reported trapped with "water rising"`))
})

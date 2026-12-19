// NIRIKSHA matching calibration: how the deterministic scores and the link rule
// behave on the worked cases in the Phase 2 plan, and that wording alone can
// never merge two reports.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'

let t
let n
let citizen

before(async () => {
  t = await createTestDb()
  n = niriksha(t)
  citizen = await t.createUser()
})

after(async () => {
  await t?.db.close()
})

test('same incident, very different wording: review, never an automatic link', async () => {
  const run = await n.run()
  const a = await n.report(run, citizen, { summary: 'Water entered our houses near the temple' })
  const b = await n.report(run, citizen, { kmNorth: 0.3, hoursAgo: 0.67, summary: 'Ward 4 street submerged, elderly stuck' })
  const s = await n.score(a, b)
  assert.equal(Number(s.text), 0, 'no specific words in common')
  assert.equal(Number(s.nonText), 0.7)
  assert.equal(Number(s.score), 0.7)
  assert.equal(s.band, 'review')
})

test('same incident, some shared specific words: automatic link', async () => {
  const run = await n.run()
  const a = await n.report(run, citizen, { summary: 'Temple school roof boat ladder crowd' })
  const b = await n.report(run, citizen, { kmNorth: 0.3, hoursAgo: 0.67, summary: 'Temple school shed cattle lane gate' })
  const s = await n.score(a, b)
  assert.equal(Number(s.textOverlap), 0.2)
  assert.equal(Number(s.text), 0.1)
  assert.equal(Number(s.score), 0.8)
  assert.equal(s.band, 'link')
})

test('identical specific wording 3.5 km apart: review, because location is not precise enough', async () => {
  const run = await n.run()
  const text = { summary: 'Sita river breached embankment near Kokkarne school' }
  const a = await n.report(run, citizen, text)
  const b = await n.report(run, citizen, { ...text, kmNorth: 3.5, hoursAgo: 0.5 })
  const s = await n.score(a, b)
  assert.equal(Number(s.text), 0.3)
  assert.equal(Number(s.score), 0.75)
  assert.equal(s.band, 'review')
})

test('8 km apart, or no coordinates in different localities: always distinct', async () => {
  const run = await n.run()
  const a = await n.report(run, citizen)
  const far = await n.report(run, citizen, { kmNorth: 8 })
  assert.deepEqual([(await n.score(a, far)).band, (await n.score(a, far)).block], ['distinct', 'too_far_apart'])

  const x = await n.report(run, citizen, { coordinates: false, locality: 'Handadi' })
  const y = await n.report(run, citizen, { coordinates: false, locality: 'Kokkarne' })
  assert.deepEqual([(await n.score(x, y)).band, (await n.score(x, y)).block], ['distinct', 'different_localities'])
})

test('template-like text in the same locality 30 h apart, without coordinates: review only', async () => {
  const run = await n.run()
  const text = { coordinates: false, summary: 'Sita river breached embankment near Kokkarne school' }
  const a = await n.report(run, citizen, text)
  const b = await n.report(run, citizen, { ...text, hoursAgo: 30 })
  const s = await n.score(a, b)
  assert.equal(Number(s.score), 0.75, 'the total reaches the link score')
  assert.equal(s.band, 'review', 'but locality without coordinates can never link')
})

test('generic emergency wording counts for nothing and cannot cause a merge', async () => {
  const run = await n.run()
  const generic = { summary: 'Flood water rising please help urgent', details: 'House flooded, people stuck, need rescue' }
  const a = await n.report(run, citizen, generic)
  const b = await n.report(run, citizen, { ...generic, kmNorth: 0.9, hoursAgo: 60, category: 'waterlogging' })
  const s = await n.score(a, b)
  assert.equal(Number(s.text), 0, 'generic words are not evidence')
  assert.equal(Number(s.score), 0.45)
  assert.equal(s.band, 'distinct')
})

test('grid: identical specific text never produces a link when location, category and time are weak', async () => {
  const run = await n.run()
  const text = { summary: 'Sita river breached embankment near Kokkarne school' }
  const a = await n.report(run, citizen, text)
  const b = await n.report(run, citizen, text)
  let checked = 0
  for (const km of [0.2, 0.8, 1.5, 3, 4.9]) {
    for (const hours of [1, 12, 48, 70]) {
      for (const category of ['flooding', 'waterlogging']) {
        await t.query(
          `update public.sanket_reports set latitude = $2, created_at = (select created_at from public.sanket_reports where id = $3) - make_interval(secs => $4), category = $5 where id = $1`,
          [b, 13.43 + km / ((2 * Math.PI * 6371) / 360), a, hours * 3600, category])
        const s = await n.score(a, b)
        assert.equal(Number(s.text), 0.3, 'identical specific text gives the maximum text score')
        assert.ok(Number(s.score) <= Number(s.nonText) + 0.3 + 1e-9)
        if (Number(s.nonText) < 0.55) assert.notEqual(s.band, 'link', `km=${km} h=${hours} ${category}: ${JSON.stringify(s)}`)
        if (s.band === 'link') assert.ok(km <= 1 && Number(s.nonText) >= 0.55)
        checked++
      }
    }
  }
  assert.equal(checked, 40)
})

test('hard blocks: simulation scope, time window and closed incidents', async () => {
  const run = await n.run()
  const sim = await n.report(run, citizen)
  const real = await t.createReport(citizen, {
    summary: 'Temple school roof boat', location: { label: 'x', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.43, longitude: 74.74 },
  })
  assert.equal((await n.score(sim, real)).block, 'different_simulation_scope')

  const old = await n.report(run, citizen, { hoursAgo: 80 })
  assert.equal((await n.score(sim, old)).block, 'outside_time_window')

  // An incident whose primary is resolved no longer accepts reports.
  const run2 = await n.run()
  const first = await n.report(run2, citizen, { summary: 'Temple school roof boat ladder crowd' })
  assert.equal((await n.consolidate(first)).decision, 'new')
  await t.query(`update public.sanket_reports set status = 'resolved' where id = $1`, [first])
  const second = await n.report(run2, citizen, { kmNorth: 0.2, summary: 'Temple school roof boat ladder crowd' })
  assert.equal((await n.match(second)).decision, 'new')
})

test('two certain matches in different incidents are ambiguous: review, no automatic link', async () => {
  const run = await n.run()
  const a1 = await n.report(run, citizen, { summary: 'Temple school roof boat' })
  const a2 = await n.report(run, citizen, { kmNorth: 0.2, summary: 'Temple school ladder crowd' })
  // Two separate incidents already exist (for example after a helper unlinked one).
  await t.query(`select public.niriksha_create_incident($1, 'agent', 'test', 'new'), public.niriksha_create_incident($2, 'agent', 'test', 'new')`, [a1, a2])
  const b = await n.report(run, citizen, { kmNorth: 0.1, summary: 'Temple school roof ladder' })
  const m = await n.match(b)
  assert.equal(m.ambiguous, true)
  assert.equal(m.decision, 'review')
  const result = await n.consolidate(b)
  assert.equal(result.decision, 'review')
  const candidates = await t.query(`select band, decision from public.niriksha_match_candidates where report_id = $1`, [b])
  assert.deepEqual(candidates.map((c) => [c.band, c.decision]), [['review', 'pending'], ['review', 'pending']])
})

test('a medical report next to a flood stays separate and is flagged as possibly related', async () => {
  const run = await n.run()
  const flood = await n.report(run, citizen)
  assert.equal((await n.consolidate(flood)).decision, 'new')
  const medical = await n.report(run, citizen, { kmNorth: 0.3, category: 'medical_assistance', summary: 'Elderly man chest pain' })
  const s = await n.score(flood, medical)
  assert.equal(s.band, 'possibly_related')
  const result = await n.consolidate(medical)
  assert.equal(result.decision, 'new')
  assert.notEqual((await n.membership(medical)).incident_id, (await n.membership(flood)).incident_id)
  const [candidate] = await t.query(`select band from public.niriksha_match_candidates where report_id = $1`, [medical])
  assert.equal(candidate.band, 'possibly_related')
})

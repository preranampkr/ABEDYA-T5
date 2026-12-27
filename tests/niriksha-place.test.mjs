// NIRIKSHA Phase 2 place: segment crossing, rivers between points (real OpenStreetMap data for
// Udupi), spelling-tolerant names, GPS accuracy on reports, and access to the reference tables.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
before(async () => { t = await createTestDb() })
after(async () => t?.db.close())

const one = async (sql, args = []) => Object.values((await t.query(sql, args))[0])[0]
const cross = (p1, p2, q1, q2) => one('select public.niriksha_segment_crossing($1,$2,$3,$4,$5,$6,$7,$8)', [...p1, ...p2, ...q1, ...q2])

test('segment crossing: a proper crossing gives its point; touching, parallel and apart give none', async () => {
  const pt = await cross([13.0, 74.0], [13.0, 74.02], [12.99, 74.01], [13.01, 74.01])
  assert.ok(Math.abs(pt[0] - 13.0) < 1e-9 && Math.abs(pt[1] - 74.01) < 1e-9, JSON.stringify(pt))
  assert.equal(await cross([13.0, 74.0], [13.0, 74.01], [13.0, 74.01], [13.01, 74.01]), null, 'ends touching')
  assert.equal(await cross([13.0, 74.0], [13.0, 74.02], [13.001, 74.0], [13.001, 74.02]), null, 'parallel')
  assert.equal(await cross([13.0, 74.0], [13.0, 74.01], [12.99, 74.02], [13.01, 74.02]), null, 'would cross only if extended')
})

test('rivers between two points, from real OpenStreetMap data', async () => {
  const between = (a, b) => one('select public.niriksha_water_between($1,$2,$3,$4)', [...a, ...b])
  const suvarna = await between([13.33761, 74.89953], [13.33868, 74.90497])
  assert.equal(suvarna.length, 1)
  assert.deepEqual([suvarna[0].name, suvarna[0].oppositeBanks, suvarna[0].bridge], ['Suvarna', true, null])

  const varahi = await between([13.63266, 74.76091], [13.6357, 74.76433])
  assert.equal(varahi[0].name, 'Varahi')
  assert.equal(varahi[0].bridge.name, 'Kundapura-Shimoga Road', 'a bridge within 300 m of the crossing is named')

  assert.deepEqual(await between([13.43, 74.74], [13.4305, 74.74]), [], 'same bank: nothing between')
})

test('names: one key for spelling variants; generic names never match', async () => {
  const key = (s) => one('select public.niriksha_name_key($1)', [s])
  assert.equal(await key('Brahmavar'), await key('Brahamavara'))
  assert.equal(await key('Brahmavara'), await key('brahmavar'))
  assert.equal(await key('Government Higher Primary School'), null)
  assert.equal(await key('Sri Krishna Temple'), 'krisn')
  assert.equal(await one('select public.niriksha_name_key($1, 4)', ['Kota']), 'kota', 'short town names when loaded as settlements')
  assert.equal(await key('Kota'), null, 'but not as landmarks')
})

test('reports store the GPS accuracy of a device fix only, and mentions resolve to real places', async () => {
  const victim = await t.createUser()
  const submit = async (location) => {
    const { data, error } = await t.rpc(victim, 'create_sanket_report', { p_report: {
      reportType: 'incident', category: 'flooding', urgency: 'high', summary: 'Water inside near Barkur Kalikamba Temple',
      details: 'Family of three.', location: { label: 'Home', locality: 'Barkur', taluk: 'Brahmavar', district: 'Udupi', ...location },
      reporter: { name: 'Test', phone: '+919800000001', contactPreference: 'phone' } } })
    assert.equal(error, null, error?.message)
    return (await t.query('select location_accuracy_m as m from public.sanket_reports where id = $1', [data]))[0].m
  }
  assert.equal(Number(await submit({ latitude: 13.4667, longitude: 74.7522, source: 'device', accuracyM: 18.44 })), 18.4)
  assert.equal(await submit({ latitude: 13.4667, longitude: 74.7522, source: 'manual', accuracyM: 18 }), null, 'typed coordinates have no measured accuracy')
  assert.equal(await submit({ latitude: 13.4667, longitude: 74.7522, source: 'device', accuracyM: 'about ten' }), null, 'nonsense is ignored, not an error')
  assert.equal(await submit({ source: 'device', accuracyM: 30 }), null, 'no coordinates, no accuracy')

  const [r] = await t.query(`select id from public.sanket_reports where summary like '%Kalikamba%' order by created_at limit 1`)
  const mentions = await one('select public.niriksha_place_mentions($1)', [r.id])
  assert.ok(mentions.some((m) => m.name === 'Barkur Kalikamba Temple' && m.kmFromGps < 0.1), JSON.stringify(mentions))
})

test('the OpenStreetMap tables are loaded, attributed and readable by staff only', async () => {
  const [c] = await t.query(`select (select count(*)::int from public.niriksha_osm_waterways) w, (select count(*)::int from public.niriksha_osm_bridges) b,
    (select count(*)::int from public.niriksha_osm_places) p, (select count(*)::int from public.niriksha_osm_water_segments) s`)
  assert.ok(c.w > 200 && c.b > 500 && c.p > 1000 && c.s > 8000, JSON.stringify(c))
  const citizen = await t.createUser()
  const helper = await t.createUser({ role: 'helper' })
  const count = (who, role = 'authenticated') => t.asRole(role, who, async (tx) =>
    (await tx.query('select count(*)::int as n from public.niriksha_osm_places')).rows[0].n)
  assert.equal(await count(helper), c.p, 'staff read the reference data')
  assert.equal(await count(citizen), 0, 'a citizen sees none of it')
  await assert.rejects(count(null, 'anon'), /permission denied/, 'anonymous access is refused')
  const { error } = await t.rpc(helper, 'niriksha_water_between', { alat: 13, alon: 74, blat: 13.1, blon: 74 })
  assert.ok(error, 'the internal functions are not callable directly, even by staff')
})

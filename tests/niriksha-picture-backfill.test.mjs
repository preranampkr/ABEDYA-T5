// First NIRIKSHA pictures for older incidents (20270101000200): the staff "compare now" action
// and the one-time backfill add pictures only where none exist, never change reports, and are
// safe to repeat.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let helper
let citizen
let place = 0

/** An incident made the way older ones were: before pictures were recorded. */
async function olderIncident() {
  place += 1
  const id = await t.createReport(citizen, { summary: `Water at the school gate ${place}`, location: { label: 'x', locality: `Old ward ${place}`, taluk: 'Udupi', district: 'Udupi', latitude: 11.5 + place * 0.3, longitude: 76.5 }, reportedImpacts: { peopleTrapped: 2 } })
  await t.query('alter table public.niriksha_incident_reports disable trigger niriksha_picture_on_membership')
  try {
    const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [id])
    assert.equal(r.ok, true, JSON.stringify(r))
    return { report: id, incident: r.incidentId }
  } finally {
    await t.query('alter table public.niriksha_incident_reports enable trigger niriksha_picture_on_membership')
  }
}
const pictureCount = async (inc) => (await t.query('select count(*)::int n from public.niriksha_incident_pictures where incident_id = $1', [inc]))[0].n
const reportHash = async (id) => (await t.query(`select md5(row_to_json(r)::text) h from public.sanket_reports r where id = $1`, [id]))[0].h

before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  citizen = await t.createUser({ role: 'victim', displayName: 'Citizen' })
})
after(async () => t?.db.close())

test('staff can ask NIRIKSHA to compare an older incident now; repeating it adds nothing', async () => {
  const x = await olderIncident()
  assert.equal(await pictureCount(x.incident), 0, 'an older incident has no picture')
  const hash = await reportHash(x.report)

  const first = await t.rpc(helper, 'ops_refresh_incident_picture', { p_incident: x.incident })
  assert.equal(first.error, null)
  assert.deepEqual([first.data.ok, first.data.recorded, first.data.versions], [true, true, 1])
  const [{ cause, picture }] = await t.query('select cause, picture from public.niriksha_incident_pictures where incident_id = $1', [x.incident])
  assert.equal(cause, 'refreshed_by_staff')
  assert.match(picture.summary, /2 people reported trapped/)

  const again = await t.rpc(helper, 'ops_refresh_incident_picture', { p_incident: x.incident })
  assert.deepEqual([again.data.recorded, again.data.versions], [false, 1], 'unchanged picture is not repeated')
  assert.equal((await t.query(`select count(*)::int n from public.audit_records where action = 'niriksha_picture_refreshed' and entity_id = $1`, [x.incident]))[0].n, 2, 'each request is audited')
  assert.equal(await reportHash(x.report), hash, 'the report is untouched')

  assert.equal((await t.rpc(citizen, 'ops_refresh_incident_picture', { p_incident: x.incident })).data?.code, 'forbidden')
  assert.ok((await t.rpc(null, 'ops_refresh_incident_picture', { p_incident: x.incident }, 'anon')).error)
  assert.equal((await t.rpc(helper, 'ops_refresh_incident_picture', { p_incident: 'INC-9999' })).data.code, 'incident_not_found')
})

test('the one-time backfill gives every incident without a picture its first one, once', async () => {
  const a = await olderIncident()
  const b = await olderIncident()
  const withPicture = await olderIncident()
  await t.rpc(helper, 'ops_refresh_incident_picture', { p_incident: withPicture.incident })
  const hashes = [await reportHash(a.report), await reportHash(b.report)]

  const migration = readFileSync('supabase/migrations/20270101000200_niriksha_picture_backfill.sql', 'utf8')
  const backfill = migration.slice(migration.indexOf('do $$'), migration.lastIndexOf('$$;') + 3)
  await t.query(backfill)
  assert.equal(await pictureCount(a.incident), 1)
  assert.equal(await pictureCount(b.incident), 1)
  assert.equal(await pictureCount(withPicture.incident), 1, 'incidents that had a picture get no extra one')
  const [{ cause }] = await t.query('select cause from public.niriksha_incident_pictures where incident_id = $1', [a.incident])
  assert.equal(cause, 'initial_backfill')

  await t.query(backfill)
  assert.equal(await pictureCount(a.incident), 1, 'running it again changes nothing')
  assert.deepEqual([await reportHash(a.report), await reportHash(b.report)], hashes, 'reports untouched')
})

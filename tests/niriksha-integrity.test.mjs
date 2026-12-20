// Database-level identity and membership rules for consolidated incidents:
// append-only history, one active membership per report, one active primary per
// incident, and the deferred commit-time integrity check.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

const tx = (fn) => t.db.transaction(fn)

/** A fresh incident with a primary report and one linked report. */
async function incidentWithLink() {
  const run = await n.run()
  const primary = await n.report(run, citizen, { summary: 'Temple school roof boat ladder crowd' })
  const linked = await n.report(run, citizen, { kmNorth: 0.2, summary: 'Temple school roof boat ladder crowd' })
  assert.equal((await n.consolidate(primary)).decision, 'new')
  assert.equal((await n.consolidate(linked)).decision, 'link')
  const p = await n.membership(primary)
  const l = await n.membership(linked)
  assert.equal(p.incident_id, l.incident_id)
  return { run, incident: p.incident_id, primary, linked, primaryRow: p.id, linkedRow: l.id }
}

test('migration applies from empty, and the backfill gives every existing report one valid incident', async () => {
  const fresh = await createTestDb()
  try {
    const owner = await fresh.createUser()
    for (let i = 0; i < 3; i++) await fresh.createReport(owner)
    // Replay the Phase 2 backfill body on these reports, as the migration would on staging.
    const sql = readFileSync(new URL('../supabase/migrations/20261220000500_niriksha_consolidation.sql', import.meta.url), 'utf8')
    const backfill = sql.slice(sql.indexOf('do $$\ndeclare\n  rep record;'), sql.lastIndexOf('commit;'))
      .replace('where origin_kind = \'user_submission\' order by created_at, id',
        'where origin_kind = \'user_submission\' and not exists (select 1 from public.niriksha_incident_reports m where m.report_id = sanket_reports.id) order by created_at, id')
    const eventsBefore = (await fresh.query('select count(*)::int as n from public.agent_events'))[0].n
    await fresh.db.exec(backfill)
    const rows = await fresh.query(`
      select r.id, count(m.id)::int as members, bool_and(m.role = 'primary' and m.cause = 'backfill') as primary_backfill
      from public.sanket_reports r left join public.niriksha_incident_reports m on m.report_id = r.id
      where r.origin_kind = 'user_submission' group by r.id`)
    assert.equal(rows.length, 3)
    assert.ok(rows.every((r) => r.members === 1 && r.primary_backfill))
    assert.equal((await fresh.query('select count(*)::int as n from public.agent_events'))[0].n, eventsBefore, 'the backfill emits no events')
    const incidents = await fresh.query(`select created_by_kind, priority_snapshot from public.niriksha_incidents`)
    assert.ok(incidents.every((i) => i.created_by_kind === 'backfill' && i.priority_snapshot === 'high'))
  } finally {
    await fresh.db.close()
  }
})

test('one active membership per report and one active primary per incident, enforced immediately', async () => {
  const { incident, primary, linked } = await incidentWithLink()
  await assert.rejects(
    t.query(`insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
             values ($1, $2, 'linked', 'linked', 'agent', 'test')`, [incident, linked]),
    /niriksha_one_active_membership_per_report/)
  await assert.rejects(
    tx(async (q) => {
      await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 'test', end_reason = 'unlinked'
                     where report_id = $1 and ended_at is null`, [linked])
      await q.query(`insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
                     values ($1, $2, 'primary', 'promoted', 'agent', 'test')`, [incident, linked])
    }),
    /niriksha_one_active_primary_per_incident/)
  assert.equal((await n.membership(primary)).role, 'primary')
})

test('history is append-only: rows are never deleted, recorded values never change, ended rows are frozen', async () => {
  const { primaryRow, linkedRow } = await incidentWithLink()
  await assert.rejects(t.query('delete from public.niriksha_incident_reports where id = $1', [linkedRow]), /append-only/)
  await assert.rejects(t.query('update public.niriksha_incident_reports set score = 0.1 where id = $1', [linkedRow]), /append-only/)
  await assert.rejects(t.query(`update public.niriksha_incident_reports set cause = 'linked' where id = $1`, [primaryRow]), /append-only/)
  await t.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'unlinked' where id = $1`, [linkedRow])
  // Ending a linked row is the one permitted change; after it the row is frozen.
  await assert.rejects(t.query(`update public.niriksha_incident_reports set ended_by = 'someone else' where id = $1`, [linkedRow]), /has ended and can never change/)
})

test('replacement creates several rows for the same report in one incident, and only one is active', async () => {
  const { incident, primary, linked } = await incidentWithLink()
  const helper = await t.createUser({ role: 'helper', displayName: 'Helper Ravi' })
  for (const [next, back] of [[linked, primary], [primary, linked]]) {
    const { data } = await t.rpc(helper, 'niriksha_replace_primary', { p_incident_id: incident, p_report_id: next, p_reason: `Swap back to ${next} for the test` })
    assert.equal(data.ok, true, JSON.stringify(data))
    assert.equal((await n.membership(next)).role, 'primary')
    assert.equal((await n.membership(back)).role, 'linked')
  }
  const history = await t.query(
    `select report_id, role, cause, end_reason from public.niriksha_incident_reports where incident_id = $1 order by id`, [incident])
  assert.equal(history.length, 6, 'two original rows plus two per replacement')
  assert.equal(history.filter((h) => h.report_id === primary).length, 3)
  assert.equal(history.filter((h) => h.end_reason === null).length, 2)
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_primary_history where incident_id = $1', [incident]))[0].n, 2)
})

test('the primary pointer must be an active primary row of the same incident (foreign key and commit check)', async () => {
  const a = await incidentWithLink()
  const b = await incidentWithLink()
  // Another incident's row: rejected by the composite foreign key at commit.
  await assert.rejects(
    t.query('update public.niriksha_incidents set primary_membership_id = $2 where id = $1', [a.incident, b.primaryRow]),
    /niriksha_primary_membership_fk|niriksha_incident_integrity/)
  // A linked row of the same incident: rejected by the integrity check.
  await assert.rejects(
    t.query('update public.niriksha_incidents set primary_membership_id = $2 where id = $1', [a.incident, a.linkedRow]),
    /pointer is not a primary row of this incident/)
})

test('deferred check: an incident and its primary may be created in either order within one transaction', async () => {
  const run = await n.run()
  const report = await n.report(run, citizen)
  await tx(async (q) => {
    const [{ id }] = (await q.query(`select nextval(pg_get_serial_sequence('public.niriksha_incident_reports', 'id')) as id`)).rows
    await q.query(`insert into public.niriksha_incidents (id, primary_membership_id, simulation_run_id, created_by_kind)
                   values ('INC-9001', $1, $2, 'human')`, [id, run])
    await q.query(`insert into public.niriksha_incident_reports (id, incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
                   values ($1, 'INC-9001', $2, 'primary', 'new', 'human', 'test')`, [id, report])
  })
  assert.equal((await n.membership(report)).incident_id, 'INC-9001')

  await assert.rejects(
    tx(async (q) => {
      await q.query(`insert into public.niriksha_incidents (id, primary_membership_id, simulation_run_id, created_by_kind)
                     values ('INC-9002', 999999, $1, 'human')`, [run])
    }),
    /niriksha_primary_membership_fk|pointer is not a primary row/)
})

test('deferred check: a transition is judged on its final state, and an unfinished one is rejected', async () => {
  const { incident, primary, linked, primaryRow, linkedRow } = await incidentWithLink()
  // End the primary, then add the replacement: between the two statements there is no active primary.
  await tx(async (q) => {
    await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'primary_replaced' where id = $1`, [primaryRow])
    await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'promoted' where id = $1`, [linkedRow])
    const [{ id }] = (await q.query(`insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
      values ($1, $2, 'primary', 'promoted', 'human', 't') returning id`, [incident, linked])).rows
    await q.query(`insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
      values ($1, $2, 'linked', 'demoted', 'human', 't')`, [incident, primary])
    await q.query('update public.niriksha_incidents set primary_membership_id = $2 where id = $1', [incident, id])
  })
  assert.equal((await n.membership(linked)).role, 'primary')

  // The same transition without the new primary row fails at commit.
  const other = await incidentWithLink()
  await assert.rejects(
    tx(async (q) => {
      await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'primary_replaced' where id = $1`, [other.primaryRow])
    }),
    /needs exactly one active primary/)
  assert.equal((await n.membership(other.primary)).role, 'primary', 'nothing was saved')

  // Forcing the checks to run early rejects the unfinished state: it fails closed.
  await assert.rejects(
    tx(async (q) => {
      await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'primary_replaced' where id = $1`, [other.primaryRow])
      await q.query('set constraints all immediate')
    }),
    /needs exactly one active primary/)
})

test('a membership moved to another incident is checked on both sides', async () => {
  const a = await incidentWithLink()
  // Only possible with the append-only guard switched off, which the test does deliberately.
  await t.query('alter table public.niriksha_incident_reports disable trigger niriksha_membership_append_only')
  try {
    await assert.rejects(
      tx(async (q) => {
        // Move A's primary row into a new incident that points at it: the new side is valid,
        // so the failure can only come from checking the old side.
        await q.query(`insert into public.niriksha_incidents (id, primary_membership_id, simulation_run_id, created_by_kind)
                       values ('INC-9100', $1, $2, 'human')`, [a.primaryRow, a.run])
        await q.query(`update public.niriksha_incident_reports set incident_id = 'INC-9100' where id = $1`, [a.primaryRow])
      }),
      // The deferred foreign key on A's pointer, or A's integrity check: both are checks of the old side.
      new RegExp(`niriksha_primary_membership_fk|niriksha_incident_integrity: ${a.incident}: pointer is not a primary row`))
  } finally {
    await t.query('alter table public.niriksha_incident_reports enable trigger niriksha_membership_append_only')
  }
  assert.equal((await n.membership(a.primary)).incident_id, a.incident)
})

test('merged incidents: no active members, a valid target, and no merge chains', async () => {
  const run = await n.run()
  const helper = await t.createUser({ role: 'helper', displayName: 'Helper Ravi' })
  const target = await n.report(run, citizen, { summary: 'Water entered our houses near the temple' })
  assert.equal((await n.consolidate(target)).decision, 'new')
  const source = await n.report(run, citizen, { kmNorth: 0.3, summary: 'Ward 4 street submerged, elderly stuck' })
  assert.equal((await n.consolidate(source)).decision, 'review')
  const sourceIncident = (await n.membership(source)).incident_id
  const targetIncident = (await n.membership(target)).incident_id
  const [candidate] = await t.query('select id::int from public.niriksha_match_candidates where report_id = $1', [source])

  const confirmed = (await t.rpc(helper, 'niriksha_confirm_match', { p_candidate_id: candidate.id, p_note: 'Same rooftop, confirmed by phone' })).data
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  const [merged] = await t.query('select status, merged_into from public.niriksha_incidents where id = $1', [sourceIncident])
  assert.deepEqual(merged, { status: 'merged', merged_into: targetIncident })
  assert.equal((await n.membership(source)).incident_id, targetIncident, 'its pointer stays on its ended primary row')

  // A merged incident with an active member.
  await assert.rejects(
    t.query(`insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
             values ($1, $2, 'linked', 'linked', 'agent', 't')`, [sourceIncident, await n.report(run, citizen, { kmNorth: 9 })]),
    /merged incident has active members/)
  // Merging into a merged target, and merging an incident that others were merged into.
  const lone = await n.report(run, citizen, { kmNorth: 20 })
  await n.consolidate(lone)
  const loneIncident = (await n.membership(lone)).incident_id
  await assert.rejects(
    tx(async (q) => {
      await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'merged' where report_id = $1 and ended_at is null`, [lone])
      await q.query(`update public.niriksha_incidents set status = 'merged', merged_into = $2 where id = $1`, [loneIncident, sourceIncident])
    }),
    /merge target missing or itself merged/)
  await assert.rejects(
    tx(async (q) => {
      await q.query(`update public.niriksha_incident_reports set ended_at = now(), ended_by = 't', end_reason = 'merged' where incident_id = $1 and ended_at is null`, [targetIncident])
      await q.query(`update public.niriksha_incidents set status = 'merged', merged_into = $2 where id = $1`, [targetIncident, loneIncident])
    }),
    /a merge target cannot itself be merged/)
})

test('the existing dispatch functions are not redefined by Phase 2', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261220000500_niriksha_consolidation.sql', import.meta.url), 'utf8')
  assert.doesNotMatch(sql, /function public\.sena_/)
  assert.doesNotMatch(sql, /alter table public\.sena_dispatch_orders/)
})

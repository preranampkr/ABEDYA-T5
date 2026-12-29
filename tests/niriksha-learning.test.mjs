// NIRIKSHA Phase 3: officer decisions become labelled pairs (append-only), a calibration report,
// and threshold proposals that never apply themselves.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'

const KM = (2 * Math.PI * 6371) / 360
let t, n, victim, helper, admin
before(async () => {
  t = await createTestDb()
  n = niriksha(t)
  victim = await t.createUser()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  admin = await t.createUser({ role: 'admin', displayName: 'Admin Ravi' })
})
after(async () => t?.db.close())

const labels = (report) => t.query('select * from public.niriksha_decision_labels where report_id = $1 order by id', [report])
let slot = 0
/** Two live (non-simulated) reports kmApart, far east of Udupi (no OpenStreetMap features there). */
async function livePair(kmApart, summary = 'Family of four on the roof near the temple tank') {
  const lat = 11 + (slot++) * 0.3
  const at = (dLat) => ({ label: 'Test point', locality: `Grama ${slot}`, taluk: 'Test', district: 'Test', latitude: lat + dLat, longitude: 76.5, source: 'device' })
  const a = await t.createReport(victim, { summary, details: 'Blue gate, coconut shop.', location: at(0) })
  assert.equal((await n.consolidate(a)).ok, true)
  const b = await t.createReport(victim, { summary, details: 'Blue gate, coconut shop.', location: at(kmApart / KM) })
  const plan = await n.match(b)
  return { a, b, plan }
}
const rpcOk = async (who, name, args) => {
  const { data, error } = await t.rpc(who, name, args)
  assert.equal(error, null, error?.message)
  return data
}

test('an officer confirming or rejecting a review records one label, with what NIRIKSHA saw', async () => {
  for (const [decision, rpc] of [['same', 'niriksha_confirm_match'], ['different', 'niriksha_reject_match']]) {
    const { b } = await livePair(1.2)
    assert.equal((await n.consolidate(b)).ok, true)
    const [cand] = await t.query(`select id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])
    assert.ok(cand, 'a review is waiting')
    const r = await rpcOk(helper, rpc, { p_candidate_id: cand.id, p_note: 'Checked the two reports side by side' })
    assert.equal(r.ok, true, JSON.stringify(r))
    const [l, ...rest] = await labels(b)
    assert.equal(rest.length, 0, 'exactly one label')
    assert.deepEqual([l.label, l.dataset, l.snapshot_kind, l.decided_by, l.candidate_id], [decision, 'live', 'at_decision', helper, cand.id])
    assert.ok(l.pair.band && l.pair.dimensions, 'the snapshot has the band and the dimensions')
    assert.match(l.algorithm, /^niriksha-/)
  }
})

test('a review closed by the system is not a judgement and is not labelled', async () => {
  const { b } = await livePair(1.2)
  await n.consolidate(b)
  const [cand] = await t.query(`select id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])
  await t.query(`update public.niriksha_match_candidates set decision = 'rejected', reviewed_at = now(), review_note = 'Closed automatically: test' where id = $1`, [cand.id])
  assert.equal((await labels(b)).length, 0)
})

test('unlinking an automatic join records a wrong automatic join; labels are append-only', async () => {
  const { b } = await livePair(0.05)
  const r = await n.consolidate(b)
  assert.equal(r.decision, 'link', 'NIRIKSHA joined them')
  const u = await rpcOk(helper, 'niriksha_unlink_report', { p_report_id: b, p_reason: 'Different family, checked by phone' })
  assert.equal(u.ok, true, JSON.stringify(u))
  const [l] = await labels(b)
  assert.deepEqual([l.label, l.source, l.was_auto_link, l.decided_by], ['different', 'unlinked', true, helper])
  await assert.rejects(t.query('update public.niriksha_decision_labels set label = $2 where id = $1', [l.id, 'same']), /append-only/)
  await assert.rejects(t.query('delete from public.niriksha_decision_labels where id = $1', [l.id]), /append-only/)

  const report = await rpcOk(helper, 'niriksha_calibration_report', {})
  assert.ok(report.live.wrongAutoJoins.some((w) => w.reportId === b), 'the wrong join is listed with its evidence')
  assert.ok(report.live.groups.every((g) => g.decisions >= 20 ? g.rate !== null : g.rate === null && /not enough decisions/.test(g.note)),
    'a rate appears only with at least 20 decisions')
})

test('simulated decisions are kept apart and never count for a proposal', async () => {
  const run = await n.run()
  const a = await n.report(run, victim, { summary: 'Simulated family on roof' })
  await n.consolidate(a)
  const b = await n.report(run, victim, { summary: 'Simulated family on roof', kmNorth: 1.2 })
  await n.consolidate(b)
  const [cand] = await t.query(`select id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [b])
  assert.ok(cand, 'the simulated pair waits for a person')
  const before = await rpcOk(helper, 'niriksha_calibration_report', {})
  const r = await rpcOk(helper, 'niriksha_reject_match', { p_candidate_id: cand.id, p_note: 'Simulation check of labels' })
  assert.equal(r.ok, true, JSON.stringify(r))
  const [l] = await labels(b)
  assert.equal(l.dataset, 'simulation')
  const after = await rpcOk(helper, 'niriksha_calibration_report', {})
  assert.equal(after.simulation.decisions, before.simulation.decisions + 1)
  assert.equal(after.live.decisions, before.live.decisions, 'live counts are untouched by simulated decisions')
})

test('the report and proposal are for staff and admins only, and the proposal needs 50 live decisions', async () => {
  const { error: citizen } = await t.rpc(victim, 'niriksha_calibration_report', {})
  assert.match(citizen?.message ?? '', /helper access is required/)
  const { error: notAdmin } = await t.rpc(helper, 'niriksha_threshold_proposal', {})
  assert.match(notAdmin?.message ?? '', /Admin access is required/)
  const p = await rpcOk(admin, 'niriksha_threshold_proposal', {})
  assert.equal(p.status, 'not_enough_decisions')
  assert.equal(p.needed, 50)
  const s = await rpcOk(admin, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 1.5, p_reason: 'Trying without evidence' })
  assert.equal(s.code, 'not_enough_decisions', 'cannot be applied without the evidence either')
})

/** Records an officer decision directly, as the triggers would. */
const decide = (pair, label) => t.query(
  `select public.niriksha_record_label($1, $2, (select incident_id from public.niriksha_incident_reports where report_id = $2 and ended_at is null),
     $3, $4, false, null, null, $5, 'Helper Asha', 'test decision', now())`,
  [pair.b, pair.a, label, label === 'same' ? 'match_confirmed' : 'match_rejected', helper])

test('a proposal is made only when it adds no wrong join, and nothing is applied by proposing', async () => {
  // Its own database, so labels from the tests above do not count here.
  const t0 = t; const n0 = n; const [v0, h0, a0] = [victim, helper, admin]
  t = await createTestDb(); n = niriksha(t)
  victim = await t.createUser(); helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' }); admin = await t.createUser({ role: 'admin' })
  try {
  // 48 duplicates already joined at 50 m, and 4 confirmed duplicates 1.2 km apart that today wait for a person.
  for (let i = 0; i < 48; i++) await decide(await livePair(0.05), 'same')
  const far = []
  for (let i = 0; i < 4; i++) { const p = await livePair(1.2); far.push(p); await decide(p, 'same') }
  const p = await rpcOk(admin, 'niriksha_threshold_proposal', {})
  assert.equal(p.status, 'proposal', JSON.stringify(p).slice(0, 600))
  assert.equal(p.proposal.wrongJoins, 0)
  assert.ok(p.proposal.sameJoined > p.now.sameJoined)
  assert.equal(p.proposal.guard, 'link_max_km')
  assert.equal(Number(p.proposal.to), 1.5)

  // Nothing was applied by proposing.
  const [{ guards }] = await t.query(`select guards from public.execution_policies where action_type = 'niriksha.consolidate_report'`)
  assert.equal(Number(guards.link_max_km), 1)

  // Two pairs officers judged different, also 1.2 km apart with the same words: the change is now unsafe.
  for (let i = 0; i < 2; i++) await decide(await livePair(1.2), 'different')
  const q = await rpcOk(admin, 'niriksha_threshold_proposal', {})
  assert.notEqual(q.proposal?.guard === 'link_max_km' && Number(q.proposal?.to) === 1.5, true, 'the unsafe change is not proposed')
  const refused = await rpcOk(admin, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 1.5, p_reason: 'Officers confirmed more duplicates' })
  assert.equal(refused.code, 'unsafe')
  assert.equal(refused.ok, false)

  // A helper can never change a threshold.
  const h = await rpcOk(helper, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 1.5, p_reason: 'Officers confirmed more duplicates' })
  assert.equal(h.code, 'forbidden')
  } finally {
    await t.db.close()
    t = t0; n = n0; victim = v0; helper = h0; admin = a0
  }
})

test('an admin applies a supported change with a reason; it is audited', async () => {
  const t0 = t; const n0 = n; const [v0, h0, a0] = [victim, helper, admin]
  t = await createTestDb(); n = niriksha(t)
  victim = await t.createUser(); helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' }); admin = await t.createUser({ role: 'admin' })
  try {
    for (let i = 0; i < 48; i++) await decide(await livePair(0.05), 'same')
    for (let i = 0; i < 4; i++) await decide(await livePair(1.2), 'same')
    const short = await rpcOk(admin, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 1.5, p_reason: 'short' })
    assert.equal(short.code, 'invalid_input', 'a reason is required')
    const odd = await rpcOk(admin, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 9, p_reason: 'Officers confirmed more duplicates' })
    assert.equal(odd.code, 'invalid_input', 'only the values the proposal considers')
    const r = await rpcOk(admin, 'niriksha_set_threshold', { p_guard: 'link_max_km', p_value: 1.5, p_reason: 'Officers confirmed 4 more duplicates at 1.2 km' })
    assert.equal(r.ok, true, JSON.stringify(r))
    const [{ guards }] = await t.query(`select guards from public.execution_policies where action_type = 'niriksha.consolidate_report'`)
    assert.equal(Number(guards.link_max_km), 1.5)
    const [audit] = await t.query(`select actor_id, changed_fields from public.audit_records where action = 'niriksha_threshold_changed'`)
    assert.equal(audit.actor_id, admin)
    assert.equal(audit.changed_fields.reason, 'Officers confirmed 4 more duplicates at 1.2 km')
    assert.equal(audit.changed_fields.evidence.wrongJoins, 0)
  } finally {
    await t.db.close()
    t = t0; n = n0; victim = v0; helper = h0; admin = a0
  }
})

test('applied to a database with past decisions, it copies them once, marked as recomputed, and changes no existing row', async () => {
  const t0 = t; const n0 = n; const [v0, h0, a0] = [victim, helper, admin]
  t = await createTestDb({ stopBefore: '20270114000100' }); n = niriksha(t)
  victim = await t.createUser(); helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' }); admin = await t.createUser({ role: 'admin' })
  try {
    const confirmed = await livePair(1.2); await n.consolidate(confirmed.b)
    const rejected = await livePair(1.2); await n.consolidate(rejected.b)
    const closed = await livePair(1.2); await n.consolidate(closed.b)
    const joined = await livePair(0.05); await n.consolidate(joined.b)
    const cand = async (r) => (await t.query(`select id from public.niriksha_match_candidates where report_id = $1 and decision = 'pending'`, [r]))[0].id
    assert.equal((await rpcOk(helper, 'niriksha_confirm_match', { p_candidate_id: await cand(confirmed.b), p_note: 'Same family, checked' })).ok, true)
    assert.equal((await rpcOk(helper, 'niriksha_reject_match', { p_candidate_id: await cand(rejected.b), p_note: 'Different houses, checked' })).ok, true)
    await t.query(`update public.niriksha_match_candidates set decision = 'rejected', reviewed_at = now(), review_note = 'Closed automatically: test' where id = $1`, [await cand(closed.b)])
    assert.equal((await rpcOk(helper, 'niriksha_unlink_report', { p_report_id: joined.b, p_reason: 'Different family, checked by phone' })).ok, true)

    const snapshot = async () => JSON.stringify(await t.query(`select
      (select json_agg(c order by id) from public.niriksha_match_candidates c) as c,
      (select json_agg(m order by id) from public.niriksha_incident_reports m) as m,
      (select json_agg(p.guards) from public.execution_policies p) as p`))
    const before = await snapshot()
    await t.applyRemaining()
    assert.equal(await snapshot(), before, 'no existing row changed')

    const rows = await t.query('select report_id, label, source, was_auto_link, snapshot_kind, dataset from public.niriksha_decision_labels order by id')
    assert.deepEqual(rows.map((r) => [r.report_id, r.label, r.source, r.was_auto_link]).sort(), [
      [confirmed.b, 'same', 'match_confirmed', false],
      [joined.b, 'different', 'unlinked', true],
      [rejected.b, 'different', 'match_rejected', false],
    ].sort(), 'the system-closed review is not copied')
    assert.ok(rows.every((r) => r.snapshot_kind === 'backfill_recomputed' && r.dataset === 'live'))
  } finally {
    await t.db.close()
    t = t0; n = n0; victim = v0; helper = h0; admin = a0
  }
})

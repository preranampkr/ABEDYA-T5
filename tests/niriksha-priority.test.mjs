// Incident priority changes: one comparison per incident per transaction, made at
// commit against the last committed value; dispatch creation coordinates through
// the same incident row lock; every input path queues exactly one comparison.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let n
let citizen
let helper

before(async () => {
  t = await createTestDb()
  n = niriksha(t)
  citizen = await t.createUser()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
})

after(async () => {
  await t?.db.close()
})

const UNIT_BASE = { label: 'Udupi base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.3409, longitude: 74.7421 }
const tx = (fn) => t.db.transaction(fn)

async function incidentOf(report) {
  return (await n.membership(report)).incident_id
}

async function state(incident) {
  const [row] = await t.query('select priority_snapshot, priority_version from public.niriksha_incidents where id = $1', [incident])
  const events = await t.query(
    `select payload from public.agent_events where event_type = 'incident.priority_changed' and aggregate_id = $1 order by id`, [incident])
  return { snapshot: row.priority_snapshot, version: row.priority_version, events: events.map((e) => e.payload) }
}

/** An assessed, verified report in its own incident, optionally dispatched at a given priority. */
async function incident({ dispatchAt = null, urgency = 'high', run = null, kmNorth = 0, assistanceNeeds = undefined } = {}) {
  const runId = run ?? await n.run()
  const report = await n.report(runId, citizen, { urgency, kmNorth, assistanceNeeds, summary: `Unique words ${Math.random().toString(36).slice(2)}` })
  assert.equal((await n.consolidate(report)).ok, true)
  await t.query('select public.medha_assess_core($1)', [report])
  await t.query(`update public.sanket_reports set verification_status = 'verified', verified_at = now(), verified_by_agent = 'TATPAR agent' where id = $1`, [report])
  let order = null
  if (dispatchAt) order = await dispatch(runId, report, dispatchAt)
  return { run: runId, report, incident: await incidentOf(report), order }
}

const newUnit = async (run) => (await n.service('sim_create_unit', { p_run_id: run, p_unit: { name: `Unit ${Math.random().toString(36).slice(2, 6)}`, agency: 'SDRF', capabilities: ['water_rescue'], location: UNIT_BASE } })).data

/** Dispatches as RAKSHA would. Inside a transaction, pass a unit created beforehand (PGlite has one connection). */
async function dispatch(run, report, priority, q = t, unit = null) {
  unit ??= await newUnit(run)
  const result = await q.query(`select public.sena_commit_assignment_core(null, 'agent', 'RAKSHA agent', $1, $2, $3, 'Go') as r`, [report, unit, priority])
  const r = (result.rows ?? result)[0].r
  assert.equal(r.ok, true, JSON.stringify(r))
  return r.order.id
}

const reportOverride = (q, report, priority) => q.query(
  `insert into public.medha_priority_overrides (report_id, previous_priority, override_priority, reason, reviewer_id, reviewer_label_snapshot)
   values ($1, 'high', $2, 'Test override with a reason', $3, 'Helper Asha')`, [report, priority, helper])

async function incidentOverride(q, incident, priority) {
  await q.query(`select set_config('request.jwt.claim.sub', $1, true)`, [helper])
  const [{ r }] = (await q.query('select public.niriksha_set_incident_priority($1, $2, $3) as r', [incident, priority, 'Helper set the incident priority'])).rows
  assert.equal(r.ok, true, JSON.stringify(r))
}

const dirtyHere = async (q) => (await q.query(
  `select incident_id from public.niriksha_priority_dirty where txid = pg_current_xact_id() order by incident_id`)).rows.map((r) => r.incident_id)

test('several inputs in one transaction give exactly one comparison and one event', async () => {
  // Assessed high under medha-rules-v5 (score 11: urgency 4, SOS 2, rescue and medical 4, 2 affected 1), so not medium.
  const s = await incident({ dispatchAt: 'high', urgency: 'critical', assistanceNeeds: ['rescue', 'medical'] })
  const before = await state(s.incident)
  assert.notEqual(before.snapshot, 'medium')
  await tx(async (q) => {
    await q.query(`update public.medha_incident_analysis set suggested_priority = 'high' where report_id = $1`, [s.report])
    await reportOverride(q, s.report, 'critical')
    await incidentOverride(q, s.incident, 'medium')
    assert.deepEqual(await dirtyHere(q), [s.incident], 'one queued comparison despite three inputs')
  })
  const after = await state(s.incident)
  assert.equal(after.snapshot, 'medium', 'the final value is kept')
  assert.equal(after.version, before.version + 1)
  assert.equal(after.events.length, before.events.length + 1)
  const event = after.events.at(-1)
  assert.deepEqual([event.from, event.to, event.orderId, event.orderPriority], [before.snapshot, 'medium', s.order, 'high'])
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_priority_dirty'))[0].n, 0, 'nothing survives commit')
})

test('a change undone within the same transaction emits nothing', async () => {
  const s = await incident({ dispatchAt: 'high' })
  const before = await state(s.incident)
  await tx(async (q) => {
    await reportOverride(q, s.report, before.snapshot === 'critical' ? 'low' : 'critical')
    await reportOverride(q, s.report, before.snapshot)
  })
  assert.deepEqual(await state(s.incident), before)
})

test('overrides made in one transaction count in the order they were made, even when the clock ties', async () => {
  // PGlite's clock moves per millisecond, so these inserts share clock values. Before the
  // strict-order trigger the random uuid broke the tie and this failed about half the time.
  const s = await incident({ dispatchAt: 'high' })
  const before = await state(s.incident)
  const other = before.snapshot === 'critical' ? 'low' : 'critical'
  for (let round = 0; round < 10; round += 1) {
    await tx(async (q) => {
      for (let i = 0; i < 5; i += 1) await reportOverride(q, s.report, i % 2 ? before.snapshot : other)
      await reportOverride(q, s.report, before.snapshot)
    })
  }
  assert.deepEqual(await state(s.incident), before, 'the last override in each transaction is the one that counts')
  const rows = await t.query(
    `select override_priority from public.medha_priority_overrides where report_id = $1 order by created_at desc, id desc limit 1`, [s.report])
  assert.equal(rows[0].override_priority, before.snapshot)
  const [counts] = await t.query(
    'select count(*)::int as n, count(distinct created_at)::int as d from public.medha_priority_overrides where report_id = $1', [s.report])
  assert.deepEqual(counts, { n: 60, d: 60 }, 'no two overrides on one report share a time')
})

test('inputs on two incidents in one transaction: at most one event each', async () => {
  const run = await n.run()
  const a = await incident({ dispatchAt: 'high', run })
  const b = await incident({ dispatchAt: 'high', run, kmNorth: 30 })
  const [beforeA, beforeB] = [await state(a.incident), await state(b.incident)]
  await tx(async (q) => {
    await reportOverride(q, a.report, 'critical')
    await incidentOverride(q, a.incident, 'low')
    await reportOverride(q, b.report, 'critical')
    assert.deepEqual(await dirtyHere(q), [a.incident, b.incident].sort())
  })
  assert.equal((await state(a.incident)).events.length, beforeA.events.length + 1)
  assert.equal((await state(b.incident)).events.length, beforeB.events.length + 1)
})

test('without an order the snapshot still moves; a dispatch then emits only if planned on another priority', async () => {
  const s = await incident()
  const before = await state(s.incident)
  await reportOverride(t, s.report, 'critical')
  const moved = await state(s.incident)
  assert.equal(moved.snapshot, 'critical')
  assert.equal(moved.events.length, 0, 'no order, no event')

  await dispatch(s.run, s.report, 'critical')
  assert.equal((await state(s.incident)).events.length, 0, 'dispatched at the current priority: nothing to report')
  assert.ok(moved.version > before.version)

  // A dispatch planned on an older priority is reported once, in the dispatch's own transaction.
  const other = await incident()
  await reportOverride(t, other.report, 'critical')
  const order = await dispatch(other.run, other.report, 'medium')
  const after = await state(other.incident)
  assert.equal(after.events.length, 1)
  assert.deepEqual([after.events[0].orderId, after.events[0].orderPriority, after.events[0].to], [order, 'medium', 'critical'])
})

test('a dispatch and a priority input in one transaction produce one combined comparison', async () => {
  const s = await incident()
  const before = await state(s.incident)
  const unit = await newUnit(s.run)
  await tx(async (q) => {
    await reportOverride(q, s.report, 'critical')
    await dispatch(s.run, s.report, 'high', q, unit)
    assert.deepEqual(await dirtyHere(q), [s.incident])
  })
  const after = await state(s.incident)
  assert.equal(after.events.length, before.events.length + 1)
  assert.deepEqual([after.events.at(-1).to, after.events.at(-1).orderPriority], ['critical', 'high'])
})

test('a replayed event key creates nothing', async () => {
  const s = await incident({ dispatchAt: 'high' })
  await reportOverride(t, s.report, 'critical')
  const { version } = await state(s.incident)
  const key = `incident.priority_changed:${s.incident}:${version}`
  const [{ id }] = await t.query(`select public.agent_emit_event('incident.priority_changed', 'incident', $1, '{}', $1, null, $2) as id`, [s.incident, key])
  assert.equal(id, null)
  assert.equal((await t.query('select count(*)::int as n from public.agent_events where idempotency_key = $1', [key]))[0].n, 1)
})

test('every input path queues exactly one comparison for each incident it touches', async () => {
  const run = await n.run()
  const s = await incident({ run })
  const linkedReport = await n.report(run, citizen, { kmNorth: 0.1, summary: (await t.query('select summary from public.sanket_reports where id = $1', [s.report]))[0].summary.replace('[SIMULATED] ', '') })
  const reviewReport = await n.report(run, citizen, { kmNorth: 0.3, summary: 'Completely different wording here' })
  const unit = await newUnit(run)
  const asHelper = (q) => q.query(`select set_config('request.jwt.claim.sub', $1, true)`, [helper])

  const paths = {
    reassessment: async (q) => q.query(`update public.medha_incident_analysis set suggested_priority = 'low' where report_id = $1`, [s.report]),
    'report override': async (q) => reportOverride(q, s.report, 'critical'),
    'incident override': async (q) => incidentOverride(q, s.incident, 'high'),
    verification: async (q) => q.query(`update public.sanket_reports set verification_status = 'disputed' where id = $1`, [s.report]),
    link: async (q) => {
      const plan = (await q.query('select public.niriksha_match_report($1) as m', [linkedReport])).rows[0].m
      assert.equal(plan.decision, 'link')
      await q.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'link', $2)`, [linkedReport, plan.incidentId])
    },
    dispatch: async (q) => dispatch(run, s.report, 'high', q, unit),
  }
  for (const [name, input] of Object.entries(paths)) {
    await assert.rejects(tx(async (q) => {
      await input(q)
      assert.deepEqual(await dirtyHere(q), [s.incident], name)
      throw new Error('rollback')
    }), /rollback/, name)
  }

  // Unlink, replace and merge, on a linked pair and a review candidate.
  await n.consolidate(linkedReport)
  await n.consolidate(reviewReport)
  const reviewIncident = await incidentOf(reviewReport)
  const [candidate] = await t.query('select id::int from public.niriksha_match_candidates where report_id = $1', [reviewReport])
  const helperPaths = {
    unlink: async (q) => (await q.query('select public.niriksha_unlink_report($1, $2) as r', [linkedReport, 'Different building nearby'])).rows[0].r,
    replace: async (q) => (await q.query('select public.niriksha_replace_primary($1, $2, $3) as r', [s.incident, linkedReport, 'Primary retracted by caller'])).rows[0].r,
    merge: async (q) => (await q.query('select public.niriksha_confirm_match($1, $2) as r', [candidate.id, 'Same street, confirmed'])).rows[0].r,
  }
  for (const [name, input] of Object.entries(helperPaths)) {
    await assert.rejects(tx(async (q) => {
      await asHelper(q)
      const r = await input(q)
      assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`)
      const dirty = await dirtyHere(q)
      if (name === 'unlink') {
        assert.equal(dirty.length, 2, 'old and new incident')
        assert.ok(dirty.includes(s.incident) && dirty.includes(r.incidentId))
      } else if (name === 'merge') {
        assert.deepEqual(dirty, [reviewIncident, s.incident].sort())
      } else {
        assert.deepEqual(dirty, [s.incident])
      }
      throw new Error('rollback')
    }), /rollback/, name)
  }
})

test('RAKSHA turns a rise above the active order into a human review and never changes the order', async () => {
  // Assessed high under medha-rules-v5 (score 10: urgency 3, SOS 2, rescue and medical 4, 2 affected 1), above the medium order.
  const s = await incident({ dispatchAt: 'medium', assistanceNeeds: ['rescue', 'medical'] })
  await reportOverride(t, s.report, 'critical')
  const db = { rpc: async (name, args) => {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  } }
  const result = await runUntilIdle({ db, composer: templateComposer, worker: 'w', agents: ['RAKSHA'] })
  assert.equal(result.failed, 0)
  // Two reviews: the order was created at medium while the incident was already high, and later rose to critical.
  const reviews = await t.query(`select status, args from public.agent_actions where action_type = 'raksha.review_response' and target_id = $1 order by created_at`, [s.report])
  assert.ok(reviews.every((r) => r.status === 'escalated'), 'only ever a human review')
  assert.deepEqual(reviews.map((r) => [r.args.orderId, r.args.to, r.args.orderPriority]), [[s.order, 'high', 'medium'], [s.order, 'critical', 'medium']])
  const [order] = await t.query('select priority, status from public.sena_dispatch_orders where id = $1', [s.order])
  assert.deepEqual(order, { priority: 'medium', status: 'dispatched' })
})

// Concurrency tests for NIRIKSHA consolidation and priority coordination. They need
// a real PostgreSQL server: PGlite (used by `npm test`) has a single connection, so
// it cannot run two transactions at once.
//
// Setup (local only; never point this at staging or production):
//   1. Run a local PostgreSQL 15+ server, e.g. a local install listening on 127.0.0.1:5432.
//   2. npm install --no-save pg
//   3. TEST_PG_URL=postgres://postgres:<password>@127.0.0.1:5432/postgres npm run test:concurrency
//
// TEST_PG_URL must point at localhost. The tests create a fresh database named
// abhedya_conc_<random>, apply every migration there, and drop it afterwards.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { SUPABASE_STUB } from '../support/supabaseTestDb.mjs'

const URL_TEXT = process.env.TEST_PG_URL ?? ''
let skipReason = null
let pg = null
if (!URL_TEXT) skipReason = 'TEST_PG_URL is not set'
else {
  const host = new URL(URL_TEXT).hostname
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) skipReason = `TEST_PG_URL must point at localhost, not ${host}`
  else {
    try {
      pg = (await import('pg')).default
    } catch {
      skipReason = "the 'pg' package is not installed (npm install --no-save pg)"
    }
  }
}

const dbName = `abhedya_conc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
let admin
let pool
const opts = { skip: skipReason ?? false }

before(async () => {
  if (skipReason) return
  admin = new pg.Client({ connectionString: URL_TEXT })
  await admin.connect()
  await admin.query(`create database ${dbName}`)
  const url = new URL(URL_TEXT)
  url.pathname = `/${dbName}`
  pool = new pg.Pool({ connectionString: url.toString(), max: 12 })
  // Dropping the database at the end ends its connections (57P01); that one error is expected.
  const expected = (e) => { if (e?.code !== '57P01') throw e }
  pool.on('error', expected)
  pool.on('connect', (client) => client.on('error', expected))
  const setup = await pool.connect()
  try {
    // Supabase's own roles may already exist on a shared server; the stub only needs them present.
    await setup.query(SUPABASE_STUB.replace(/create role (\w+) nologin( bypassrls)?;/g,
      (_, role, bypass) => `do $r$ begin create role ${role} nologin${bypass ?? ''}; exception when duplicate_object or unique_violation then null; end $r$;`))
    const dir = new URL('../../supabase/migrations/', import.meta.url)
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await setup.query(await readFile(new URL(file, dir), 'utf8'))
    }
  } finally {
    setup.release()
  }
})

after(async () => {
  if (skipReason) return
  await pool?.end()
  await admin.query(`drop database if exists ${dbName} with (force)`)
  await admin.end()
})

const q = async (sql, params) => (await pool.query(sql, params)).rows

/** Re-runs the commit-time integrity check over every incident and checks membership invariants. */
async function assertAllIncidentsValid() {
  await q(`do $v$ declare i record; begin for i in select id from public.niriksha_incidents loop
            perform public.niriksha_check_incident(i.id); end loop; end $v$`)
  const [dup] = await q(`select count(*)::int as n from (select report_id from public.niriksha_incident_reports
                         where ended_at is null group by report_id having count(*) > 1) x`)
  assert.equal(dup.n, 0, 'no report has two active memberships')
  const [orphans] = await q(`select count(*)::int as n from public.sena_dispatch_orders d
                             where not exists (select 1 from public.niriksha_dispatch_links l where l.order_id = d.id)`)
  assert.equal(orphans.n, 0, 'every dispatch order is linked to an incident')
}

async function user() {
  const id = randomUUID()
  await q(`insert into auth.users (id, email) values ($1, $2)`, [id, `${id}@example.test`])
  return id
}

async function run() {
  return (await q(`select public.sim_start_run('concurrency', null) as id`))[0].id
}

async function report(runId, owner, { kmNorth = 0, summary = 'Temple school roof boat ladder crowd', urgency = 'high' } = {}) {
  const latitude = 13.43 + kmNorth / ((2 * Math.PI * 6371) / 360)
  const payload = { category: 'flooding', urgency, summary, assistanceNeeds: ['rescue'],
    location: { label: 'x', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude, longitude: 74.74 } }
  return (await q(`select public.sim_create_incident($1, $2, $3) as id`, [runId, owner, payload]))[0].id
}

async function unit(runId) {
  return (await q(`select public.sim_create_unit($1, $2) as id`, [runId,
    { name: `U-${randomUUID().slice(0, 4)}`, agency: 'SDRF', capabilities: ['water_rescue'],
      location: { label: 'b', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.34, longitude: 74.74 } }]))[0].id
}

/** Runs fn in its own transaction on its own connection. */
async function inTx(fn) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function consolidateWithRetry(reportId) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const plan = (await q('select public.niriksha_match_report($1) as m', [reportId]))[0].m
    const result = await inTx(async (c) => (await c.query(
      `select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, $2, $3) as r`,
      [reportId, plan.decision, plan.incidentId ?? null])).rows[0].r)
    if (result.ok) return { ...result, attempt }
    assert.equal(result.code, 'stale_consolidation')
  }
  throw new Error('no progress after 5 attempts')
}

async function verifyAndAssess(reportId) {
  await q('select public.medha_assess_core($1)', [reportId])
  await q(`update public.sanket_reports set verification_status = 'verified', verified_at = now(), verified_by_agent = 'TATPAR agent' where id = $1`, [reportId])
}

const incidentOf = async (reportId) =>
  (await q('select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [reportId]))[0].incident_id
const priorityEvents = async (incident) =>
  (await q(`select payload from public.agent_events where event_type = 'incident.priority_changed' and aggregate_id = $1 order by id`, [incident])).map((r) => r.payload)
const override = (c, reportId, priority, helper) => c.query(
  `insert into public.medha_priority_overrides (report_id, previous_priority, override_priority, reason, reviewer_id, reviewer_label_snapshot)
   values ($1, 'high', $2, 'Concurrency test override', $3, 'Helper')`, [reportId, priority, helper])
const dispatchIn = (c, reportId, unitId, priority) => c.query(
  `select public.sena_commit_assignment_core(null, 'agent', 'RAKSHA agent', $1, $2, $3, 'Go') as r`, [reportId, unitId, priority])

test('two near-identical reports consolidated at the same time end up in one incident', opts, async () => {
  const owner = await user()
  const runId = await run()
  const a = await report(runId, owner)
  const b = await report(runId, owner, { kmNorth: 0.1 })
  // Both plans are made before either executes, so both say "new".
  const plans = await Promise.all([a, b].map(async (id) => (await q('select public.niriksha_match_report($1) as m', [id]))[0].m))
  assert.deepEqual(plans.map((p) => p.decision), ['new', 'new'])
  const first = await Promise.all([a, b].map((id, i) => inTx(async (c) => (await c.query(
    `select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, $2, null) as r`, [id, plans[i].decision])).rows[0].r)))
  const stale = first.filter((r) => !r.ok)
  assert.equal(stale.length, 1, `exactly one stale plan: ${JSON.stringify(first)}`)
  assert.equal(stale[0].code, 'stale_consolidation')
  assert.equal(stale[0].actual.decision, 'link', 'under the lock it saw the other report')
  // The stale one re-plans and links.
  const loser = first[0].ok ? b : a
  const retried = await consolidateWithRetry(loser)
  assert.equal(retried.decision, 'link')
  assert.equal(await incidentOf(a), await incidentOf(b))
  assert.equal((await q(`select count(*)::int as n from public.niriksha_incident_reports where report_id = any($1::text[]) and ended_at is null`, [[a, b]]))[0].n, 2)
})

test('reports in distant cells and localities do not wait for each other', opts, async () => {
  const owner = await user()
  const runId = await run()
  const near = await report(runId, owner)
  const far = await report(runId, owner, { kmNorth: 30 })
  await q(`update public.sanket_reports set locality = 'Kokkarne' where id = $1`, [far])
  const holder = await pool.connect()
  try {
    await holder.query('begin')
    await holder.query('select public.niriksha_lock_area($1)', [near])
    const other = await pool.connect()
    try {
      await other.query('begin')
      await other.query(`set local lock_timeout = '2s'`)
      await other.query('select public.niriksha_lock_area($1)', [far])   // must not block
      await other.query('rollback')
    } finally {
      other.release()
    }
  } finally {
    await holder.query('rollback')
    holder.release()
  }
})

test('dispatch first, priority raised second: one event naming the order', opts, async () => {
  const owner = await user()
  const helper = await user()
  const runId = await run()
  const r = await report(runId, owner, { summary: 'Unique alpha words here' })
  await consolidateWithRetry(r)
  await verifyAndAssess(r)
  const u = await unit(runId)
  const incident = await incidentOf(r)
  const current = (await q(`select priority_snapshot from public.niriksha_incidents where id = $1`, [incident]))[0].priority_snapshot

  const d = await pool.connect()
  const p = await pool.connect()
  try {
    await d.query('begin')
    const order = (await dispatchIn(d, r, u, current)).rows[0].r.order.id
    await p.query('begin')
    let raisedDone = false
    const raised = override(p, r, current === 'critical' ? 'low' : 'critical', helper).then(() => { raisedDone = true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(raisedDone, false, 'the priority input waits for the dispatch to commit')
    await d.query('commit')
    await raised
    await p.query('commit')
    const events = await priorityEvents(incident)
    assert.equal(events.length, 1)
    assert.equal(events[0].orderId, order)
  } finally {
    d.release()
    p.release()
  }
})

test('priority raised first, then a dispatch planned on the old priority: one event with the order priority', opts, async () => {
  const owner = await user()
  const helper = await user()
  const runId = await run()
  const r = await report(runId, owner, { summary: 'Unique beta words here' })
  await consolidateWithRetry(r)
  await verifyAndAssess(r)
  const u = await unit(runId)
  const incident = await incidentOf(r)
  const old = (await q(`select priority_snapshot from public.niriksha_incidents where id = $1`, [incident]))[0].priority_snapshot
  const raisedTo = old === 'critical' ? 'low' : 'critical'

  const p = await pool.connect()
  const d = await pool.connect()
  try {
    await p.query('begin')
    await override(p, r, raisedTo, helper)                           // holds the incident lock
    await d.query('begin')
    let dispatchDone = false
    const dispatched = dispatchIn(d, r, u, old).then((x) => { dispatchDone = true; return x })   // planned on the old value
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(dispatchDone, false, 'the dispatch waits for the priority change to commit')
    await p.query('commit')
    await dispatched
    await d.query('commit')
    const events = await priorityEvents(incident)
    assert.equal(events.length, 1)
    assert.deepEqual([events[0].orderPriority, events[0].to], [old, raisedTo])
  } finally {
    p.release()
    d.release()
  }
})

test('racing dispatch and priority change, 50 runs: the order matches the final priority or one event exists', opts, async () => {
  const owner = await user()
  const helper = await user()
  for (let i = 0; i < 50; i++) {
    const runId = await run()
    const r = await report(runId, owner, { summary: `Unique race ${i} words` })
    await consolidateWithRetry(r)
    await verifyAndAssess(r)
    const u = await unit(runId)
    const incident = await incidentOf(r)
    const old = (await q(`select priority_snapshot from public.niriksha_incidents where id = $1`, [incident]))[0].priority_snapshot
    const next = old === 'critical' ? 'low' : 'critical'
    await Promise.all([
      inTx((c) => dispatchIn(c, r, u, old)),
      inTx((c) => override(c, r, next, helper)),
    ])
    const [{ priority }] = await q(`select priority from public.sena_dispatch_orders where incident_id = $1`, [r])
    const [{ priority_snapshot: final }] = await q(`select priority_snapshot from public.niriksha_incidents where id = $1`, [incident])
    const events = await priorityEvents(incident)
    assert.equal(final, next)
    assert.ok(priority === final || events.length === 1, `run ${i}: order ${priority}, final ${final}, events ${events.length}`)
    assert.ok(events.length <= 1)
  }
})

test('no deadlocks across many mixed link, verify and dispatch transactions', opts, async () => {
  const owner = await user()
  const helper = await user()
  const runId = await run()
  const reports = []
  for (let i = 0; i < 20; i++) reports.push(await report(runId, owner, { kmNorth: (i % 5) * 0.2, summary: `Temple school roof ${i % 3}` }))
  // Half the reports are assessed and verified up front, so their dispatches really commit
  // while consolidation, verification and overrides run on the same incidents.
  for (let i = 0; i < reports.length; i += 2) await verifyAndAssess(reports[i])
  const units = []
  for (let i = 0; i < 20; i++) units.push(await unit(runId))
  const errors = []
  const outcomes = []
  const ops = []
  for (let i = 0; i < 200; i++) {
    const r = reports[i % reports.length]
    const kind = i % 4
    ops.push((async () => {
      try {
        if (kind === 0) await consolidateWithRetry(r)
        else if (kind === 1) await inTx((c) => c.query(`update public.sanket_reports set verification_status = 'verified', verified_at = now(), verified_by_agent = 'TATPAR agent' where id = $1 and verification_status = 'unverified'`, [r]))
        else if (kind === 2) {
          const result = (await inTx((c) => dispatchIn(c, r, units[i % units.length], 'high'))).rows[0].r
          outcomes.push(result.ok ? 'dispatched' : result.code)
        }
        else await inTx((c) => override(c, r, 'critical', helper))
      } catch (error) {
        errors.push(error)
      }
    })())
  }
  await Promise.all(ops)
  const deadlocks = errors.filter((e) => e.code === '40P01')
  assert.equal(deadlocks.length, 0, deadlocks.map((e) => e.message).join('\n'))
  // Any other error must be an expected business refusal, never an integrity failure.
  const unexpected = errors.filter((e) => !/stale|unit_unavailable|already/i.test(e.message ?? ''))
  assert.deepEqual(unexpected.map((e) => `${e.code} ${e.message}`), [])
  const tally = outcomes.reduce((m, o) => ({ ...m, [o]: (m[o] ?? 0) + 1 }), {})
  console.log(`mixed workload: 200 transactions, ${errors.length} exceptions, 0 deadlocks; dispatch results ${JSON.stringify(tally)}`)
  const [{ n: orders }] = await q(`select count(*)::int as n from public.sena_dispatch_orders where incident_id = any($1::text[])`, [reports])
  assert.equal(orders, tally.dispatched ?? 0)
  assert.ok((tally.dispatched ?? 0) >= 5, `dispatch locking was exercised: ${JSON.stringify(tally)}`)
  await assertAllIncidentsValid()
})

test('the test database is local and isolated', opts, async () => {
  const [row] = await q(`select current_database() as db, inet_server_addr()::text as addr, version() as v`)
  assert.equal(row.db, dbName)
  assert.match(row.db, /^abhedya_conc_/)
  // In GitHub Actions the server is a throwaway service container reached through localhost, so it
  // reports its private container address. Anywhere else it must be loopback or a local socket.
  const container = process.env.GITHUB_ACTIONS === 'true' && /^(172\.(1[6-9]|2\d|3[01])|10)\./.test(row.addr ?? '')
  assert.ok(['127.0.0.1/32', '::1/128', null].includes(row.addr) || container, row.addr)
  console.log(`isolated database ${row.db} on ${row.addr ?? 'local socket'}: ${row.v.split(',')[0]}`)
})

test('many reports created and consolidated at the same time: every report in exactly one valid incident', opts, async () => {
  const owner = await user()
  const runId = await run()
  // Three clusters of five near-identical reports, created concurrently.
  const created = await Promise.all(Array.from({ length: 15 }, (_, i) =>
    report(runId, owner, { kmNorth: Math.floor(i / 5) * 20 + (i % 5) * 0.05, summary: `Cluster ${Math.floor(i / 5)} temple school roof boat` })))
  await Promise.all(created.map((id) => consolidateWithRetry(id)))
  const incidents = await Promise.all(created.map(incidentOf))
  for (let cluster = 0; cluster < 3; cluster++) {
    const ids = new Set(incidents.slice(cluster * 5, cluster * 5 + 5))
    assert.equal(ids.size, 1, `cluster ${cluster} is one incident: ${[...ids]}`)
  }
  assert.equal(new Set(incidents).size, 3, 'clusters 20 km apart stay separate')
  await assertAllIncidentsValid()
})

test('two helpers replace the same primary at once: the incident lock serialises them, one primary remains', opts, async () => {
  const owner = await user()
  const helper = await user()
  await q(`update public.user_profiles set role = 'helper' where id = $1`, [helper])
  const runId = await run()
  const ids = []
  for (let i = 0; i < 3; i++) ids.push(await report(runId, owner, { kmNorth: i * 0.05, summary: 'Temple school roof boat ladder crowd' }))
  for (const id of ids) await consolidateWithRetry(id)
  const incident = await incidentOf(ids[0])
  const asHelper = (c) => c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [helper])
  const results = await Promise.all([ids[1], ids[2]].map((next) => inTx(async (c) => {
    await asHelper(c)
    return (await c.query('select public.niriksha_replace_primary($1, $2, $3) as r', [incident, next, 'Original caller retracted'])).rows[0].r
  })))
  assert.ok(results.every((r) => r.ok), JSON.stringify(results), 'serialised by the incident lock, both apply in turn')
  const primaries = await q(`select report_id from public.niriksha_incident_reports where incident_id = $1 and role = 'primary' and ended_at is null`, [incident])
  assert.equal(primaries.length, 1)
  assert.equal((await q('select count(*)::int as n from public.niriksha_primary_history where incident_id = $1', [incident]))[0].n, 2)
  await assertAllIncidentsValid()
})

test('unlink racing a primary replacement on the same report: one succeeds, the other is refused cleanly', opts, async () => {
  const owner = await user()
  const helper = await user()
  await q(`update public.user_profiles set role = 'helper' where id = $1`, [helper])
  const runId = await run()
  const a = await report(runId, owner, { summary: 'Temple school roof boat ladder crowd' })
  const b = await report(runId, owner, { kmNorth: 0.05, summary: 'Temple school roof boat ladder crowd' })
  await consolidateWithRetry(a)
  await consolidateWithRetry(b)
  const incident = await incidentOf(a)
  const asHelper = (c) => c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [helper])
  const [unlink, replace] = await Promise.all([
    inTx(async (c) => { await asHelper(c); return (await c.query('select public.niriksha_unlink_report($1, $2) as r', [b, 'Different building nearby'])).rows[0].r }),
    inTx(async (c) => { await asHelper(c); return (await c.query('select public.niriksha_replace_primary($1, $2, $3) as r', [incident, b, 'Original caller retracted'])).rows[0].r }),
  ])
  const outcomes = [unlink, replace].map((r) => r.ok ? 'ok' : r.code)
  assert.equal(outcomes.filter((o) => o === 'ok').length, 1, JSON.stringify(outcomes))
  assert.ok(outcomes.some((o) => ['not_a_linked_member', 'primary_cannot_be_unlinked', 'stale_membership'].includes(o)), JSON.stringify(outcomes))
  await assertAllIncidentsValid()
})

test('integrity constraints hold under contention: concurrent duplicate primaries and memberships are refused', opts, async () => {
  const owner = await user()
  const runId = await run()
  const a = await report(runId, owner, { summary: 'Unique gamma words here' })
  await consolidateWithRetry(a)
  const incident = await incidentOf(a)
  const extra = await report(runId, owner, { kmNorth: 40, summary: 'Unique delta words here' })
  // Two sessions try to give the same report an active membership at the same time.
  const insert = (role) => inTx((c) => c.query(
    `insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
     values ($1, $2, $3, 'linked', 'agent', 'race')`, [incident, extra, role]))
  const settled = await Promise.allSettled([insert('linked'), insert('linked')])
  assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(settled.find((r) => r.status === 'rejected').reason.message, /niriksha_one_active_membership_per_report/)
  // A second active primary is refused even when the first commits concurrently.
  const another = await report(runId, owner, { kmNorth: 60, summary: 'Unique epsilon words here' })
  await assert.rejects(inTx((c) => c.query(
    `insert into public.niriksha_incident_reports (incident_id, report_id, role, cause, linked_by_kind, linked_by_label)
     values ($1, $2, 'primary', 'promoted', 'agent', 'race')`, [incident, another])), /niriksha_one_active_primary_per_incident/)
  await assertAllIncidentsValid()
})

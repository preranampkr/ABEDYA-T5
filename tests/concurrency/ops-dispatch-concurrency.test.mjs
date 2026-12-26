// Concurrency tests for idempotent operator mutations (ops_dispatch, ops_decide_action).
// They need a real PostgreSQL server; see niriksha-concurrency.test.mjs for setup:
//   TEST_PG_URL=postgres://postgres:<password>@127.0.0.1:5432/postgres npm run test:concurrency
// TEST_PG_URL must point at localhost. A fresh database is created and dropped.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { SUPABASE_STUB } from '../support/supabaseTestDb.mjs'

const URL_TEXT = process.env.TEST_PG_URL ?? ''
let skipReason = null
let pg = null
if (!URL_TEXT) skipReason = 'TEST_PG_URL is not set'
else if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(URL_TEXT).hostname)) skipReason = 'TEST_PG_URL must point at localhost'
else {
  try {
    pg = (await import('pg')).default
  } catch {
    skipReason = "the 'pg' package is not installed (npm install --no-save pg)"
  }
}

const dbName = `abhedya_ops_${randomUUID().replace(/-/g, '').slice(0, 12)}`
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

async function user(role) {
  const id = randomUUID()
  await q(`insert into auth.users (id, email) values ($1, $2)`, [id, `${id}@example.test`])
  if (role !== 'victim') await q(`update public.user_profiles set role = $2, account_status = 'active' where id = $1`, [id, role])
  return id
}

/** Calls fn(args) as an authenticated user, in its own transaction on its own connection. */
async function asUser(userId, sql, params) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query('set local role authenticated')
    const { rows } = await client.query(sql, params)
    await client.query('commit')
    return rows[0]
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** A verified live report, created through the citizen RPC and verified by the helper. */
async function verifiedReport(owner, helper, summary) {
  const { id } = await asUser(owner, 'select public.create_sanket_report($1::jsonb) as id', [{
    reportType: 'sos', category: 'flooding', urgency: 'high', summary, details: 'Concurrency test',
    location: { label: 'x', locality: 'Kundapura', taluk: 'Kundapura', district: 'Udupi' },
    assistanceNeeds: ['rescue'], reporter: { name: 'Test Reporter', phone: '+910000000000', contactPreference: 'phone' },
  }])
  await asUser(helper, "select public.record_medha_review($1, 'verified', 'Verified by phone call')", [id])
  return id
}

const dispatchSql = `select public.ops_dispatch($1, $2, $3, 'high', 'Concurrency check', 'live_demo') as r`

test('ten simultaneous dispatches of one incident with different keys create exactly one order', opts, async () => {
  const helper = await user('helper')
  const owner = await user('victim')
  const report = await verifiedReport(owner, helper, 'Concurrency: family on a roof')
  const units = []
  for (let i = 0; i < 10; i++) {
    const id = `UNIT-CONC-${i}`
    await q(`insert into public.sena_response_units (id, name, agency, call_sign, leader, phone, personnel_count, status,
      capabilities, base_location, current_location) values ($1, $1, 'SDRF', $1, 'L', '+910000000001', 4, 'available', '{water_rescue}', $2, $2)`,
      [id, { label: 'b', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi' }])
    units.push(id)
  }

  const results = await Promise.all(units.map((unit, i) =>
    asUser(helper, dispatchSql, [`conc-dispatch-${i}-${randomUUID()}`, report, unit]).then((row) => row.r)))
  const ok = results.filter((r) => r.ok)
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => r.code ?? 'ok')))
  assert.ok(results.filter((r) => !r.ok).every((r) => r.code === 'incident_already_dispatched'))
  const [{ n }] = await q(`select count(*)::int as n from public.sena_dispatch_orders where incident_id = $1`, [report])
  assert.equal(n, 1)
})

test('ten simultaneous retries with the same key run once and replay the same order', opts, async () => {
  const helper = await user('helper')
  const owner = await user('victim')
  const report = await verifiedReport(owner, helper, 'Concurrency: elderly couple upstairs')
  await q(`insert into public.sena_response_units (id, name, agency, call_sign, leader, phone, personnel_count, status,
    capabilities, base_location, current_location) values ('UNIT-CONC-SAME', 'U', 'SDRF', 'U', 'L', '+910000000001', 4, 'available', '{water_rescue}', $1, $1)`,
    [{ label: 'b', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi' }])

  const key = `conc-same-${randomUUID()}`
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    asUser(helper, dispatchSql, [key, report, 'UNIT-CONC-SAME']).then((row) => row.r)))
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.map((r) => r.code ?? 'ok')))
  assert.equal(results.filter((r) => !r.replayed).length, 1, 'exactly one call ran')
  assert.equal(new Set(results.map((r) => r.order.id)).size, 1, 'every caller sees the same order')
})


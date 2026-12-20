// In-process PostgreSQL (PGlite) loaded with every migration in supabase/migrations.
// Supabase provides the auth schema, auth.uid() and the anon/authenticated/service_role
// roles; this file stubs the minimum of them so the migrations run unchanged.
import { PGlite } from '@electric-sql/pglite'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'

const MIGRATIONS_DIR = new URL('../../supabase/migrations/', import.meta.url)

export const SUPABASE_STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  is_anonymous boolean not null default false
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
`

const VALID_IDENTIFIER = /^[a-z_][a-z0-9_]*$/

/**
 * Applies every migration. With `stopBefore` (a migration file name prefix), stops before
 * that migration; `applyRemaining()` then applies the rest, so a test can seed data first.
 * `applyRemaining(untilBefore)` stops before the migration with that prefix instead.
 */
export async function createTestDb({ stopBefore = null } = {}) {
  const db = new PGlite()
  await db.exec(SUPABASE_STUB)
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql')).sort()
  const cut = stopBefore ? files.findIndex((name) => name.startsWith(stopBefore)) : -1
  if (stopBefore && cut < 0) throw new Error(`No migration starts with ${stopBefore}`)
  const now = cut < 0 ? files : files.slice(0, cut)
  for (const file of now) {
    await db.exec(await readFile(new URL(file, MIGRATIONS_DIR), 'utf8'))
  }
  const wrapped = wrap(db, files)
  wrapped.applyRemaining = async (untilBefore = null) => {
    const end = untilBefore ? files.findIndex((name) => name.startsWith(untilBefore)) : files.length
    if (end < 0) throw new Error(`No migration starts with ${untilBefore}`)
    for (const file of cut < 0 ? [] : files.slice(cut, end)) {
      await db.exec(await readFile(new URL(file, MIGRATIONS_DIR), 'utf8'))
    }
  }
  return wrapped
}

function toSupabaseError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === 'string' ? error.code : undefined,
    details: error?.detail ?? null,
    hint: error?.hint ?? null,
  }
}

function wrap(db, migrations) {
  /** Runs fn inside one transaction as the given database role and JWT subject, like a PostgREST request. */
  async function asRole(role, userId, fn) {
    return db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId ?? ''])
      await tx.exec(`set local role ${role}`)
      return fn(tx)
    })
  }

  /** Calls public.<name>(...) with named arguments; returns { data, error } like supabase-js. */
  async function rpc(userId, name, args = {}, role = 'authenticated') {
    if (!VALID_IDENTIFIER.test(name)) throw new Error(`Invalid function name ${name}`)
    const keys = Object.keys(args)
    for (const key of keys) {
      if (!VALID_IDENTIFIER.test(key)) throw new Error(`Invalid argument name ${key}`)
    }
    const params = keys.map((key, index) => `${key} => $${index + 1}`).join(', ')
    const values = keys.map((key) => {
      const value = args[key]
      return value !== null && typeof value === 'object' ? JSON.stringify(value) : value
    })
    try {
      const result = await asRole(role, userId, (tx) =>
        tx.query(`select public.${name}(${params}) as result`, values),
      )
      return { data: result.rows[0]?.result ?? null, error: null }
    } catch (error) {
      return { data: null, error: toSupabaseError(error) }
    }
  }

  /** A minimal supabase-js stand-in whose rpc() runs against this database as one user. */
  function clientFor(userId) {
    return {
      rpc: (name, args) => rpc(userId, name, args),
      from() {
        throw new Error('Table queries are not emulated by the test client; use rpc().')
      },
    }
  }

  async function createUser({ role = 'victim', status = 'active', displayName, anonymous = false, metadata = {} } = {}) {
    const id = randomUUID()
    // Supabase anonymous sessions have no email and is_anonymous = true.
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, is_anonymous) values ($1, $2, $3, $4)`, [
      id,
      anonymous ? null : `${id}@example.test`,
      JSON.stringify({ ...(displayName ? { display_name: displayName } : {}), ...metadata }),
      anonymous,
    ])
    if (role !== 'victim' || status !== 'active') {
      await db.query(`update public.user_profiles set role = $2, account_status = $3 where id = $1`, [id, role, status])
    }
    return id
  }

  async function createReport(victimId, overrides = {}) {
    const payload = {
      reportType: 'sos',
      category: 'flooding',
      urgency: 'high',
      location: { label: 'Test locality', locality: 'Kundapura', taluk: 'Kundapura', district: 'Udupi' },
      assistanceNeeds: ['rescue'],
      summary: 'Water entering homes',
      details: 'Family of four on the roof.',
      reporter: { name: 'Test Reporter', phone: '+910000000000', contactPreference: 'phone' },
      ...overrides,
    }
    const { data, error } = await rpc(victimId, 'create_sanket_report', { p_report: payload })
    if (error) throw new Error(`create_sanket_report failed: ${error.message}`)
    return data
  }

  async function verifyReport(helperId, reportId) {
    const { error } = await rpc(helperId, 'record_medha_review', {
      p_report_id: reportId,
      p_action: 'verified',
      p_note: 'Verified by phone call',
    })
    if (error) throw new Error(`record_medha_review failed: ${error.message}`)
  }

  async function moveReportToReview(helperId, reportId) {
    for (const status of ['incoming', 'under_review']) {
      const { error } = await rpc(helperId, 'transition_sanket_report', { p_report_id: reportId, p_to_status: status })
      if (error) throw new Error(`transition to ${status} failed: ${error.message}`)
    }
  }

  async function createUnit(overrides = {}) {
    const id = overrides.id ?? `UNIT-TEST-${randomUUID().slice(0, 8)}`
    const location = JSON.stringify({ label: 'Test base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi' })
    await db.query(
      `insert into public.sena_response_units
         (id, name, agency, call_sign, leader, phone, personnel_count, status, capabilities, base_location, current_location)
       values ($1, $2, 'SDRF', $3, 'Test Leader', '+910000000001', 6, $4, '{water_rescue}', $5, $5)`,
      [id, overrides.name ?? `Test Unit ${id.slice(-8)}`, `T-${id.slice(-4)}`, overrides.status ?? 'available', location],
    )
    return id
  }

  async function query(sql, params) {
    return (await db.query(sql, params)).rows
  }

  return { db, migrations, rpc, clientFor, asRole, createUser, createReport, verifyReport, moveReportToReview, createUnit, query }
}

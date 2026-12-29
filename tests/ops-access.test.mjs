// The operations workspace reads only what row-level security lets staff see, and
// writes only through authorised paths. The table and RPC names are taken from the
// workspace source, so this test follows the code rather than a copied list.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'

const OPS_DIR = new URL('../src/features/ops/', import.meta.url)

async function opsSources() {
  const files = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
      if (entry.isDirectory()) await walk(url)
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push({ name: entry.name, text: await readFile(url, 'utf8') })
    }
  }
  await walk(OPS_DIR)
  return files
}

const unique = (values) => [...new Set(values)].sort()

let t
let source
let tables
let rpcs
let helper
let adminUser
let victim
let otherVictim
let ownReport

before(async () => {
  source = await opsSources()
  const all = source.map((f) => f.text).join('\n')
  tables = unique([...all.matchAll(/\.from\('([a-z_]+)'\)/g)].map((m) => m[1]))
  rpcs = unique([...all.matchAll(/(?:\.rpc|callRpc|callOutcomeRpc)\('([a-z_]+)'/g)].map((m) => m[1]))
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  adminUser = await t.createUser({ role: 'admin', displayName: 'Admin Ravi' })
  victim = await t.createUser()
  otherVictim = await t.createUser()
  // Some data in every table the workspace reads.
  const n = niriksha(t)
  ownReport = await t.createReport(victim)
  await t.createReport(otherVictim, { summary: 'Another family needs help' })
  const run = await n.run()
  const simulated = await n.report(run, otherVictim, { summary: 'Simulated report for the workspace test' })
  await n.consolidate(simulated)
  await t.query('select public.medha_assess_core($1)', [ownReport])
  assert.equal((await n.consolidate(ownReport)).ok, true)
})

after(async () => {
  await t?.db.close()
})

const selectAs = (userId, table) => t.asRole('authenticated', userId, async (tx) => (await tx.query(`select * from public.${table}`)).rows)

test('the workspace never writes a table directly', () => {
  for (const { name, text } of source) {
    assert.doesNotMatch(text, /\.from\([^)]*\)[\s\S]{0,200}?\.(insert|update|upsert|delete)\(/, `${name} must not write tables directly`)
    assert.doesNotMatch(text, /\.(insert|upsert)\(/, `${name} must not insert rows`)
  }
  assert.ok(tables.length >= 15, `found the workspace's table reads: ${tables}`)
})

test('every API endpoint the workspace calls requires a helper or admin', async () => {
  const all = source.map((f) => f.text).join('\n')
  const endpoints = unique([...all.matchAll(/apiRequest\('([^']+)'/g)].map((m) => m[1]))
  assert.deepEqual(endpoints, ['/api/agents', '/api/sena'])
  for (const file of ['../api/agents/index.ts', '../api/sena/index.ts']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8')
    assert.match(text, /authenticate\(req, res, \['helper', 'admin'\]\)/, file)
  }
})

test('helpers and administrators can read every table the workspace loads', async () => {
  for (const userId of [helper, adminUser]) {
    for (const table of tables) {
      const rows = await selectAs(userId, table)
      assert.ok(Array.isArray(rows), table)
    }
    const incidents = await selectAs(userId, 'niriksha_incidents')
    assert.ok(incidents.length >= 2, 'staff see consolidated incidents')
    const { data, error } = await t.rpc(userId, 'get_medha_incidents')
    assert.equal(error, null)
    assert.ok(data.some((r) => r.id === ownReport))
  }
})

test('citizens see none of the staff data the workspace shows', async () => {
  const staffOnly = tables.filter((table) => !['user_profiles', 'niriksha_observations', 'niriksha_risk_assessments', 'sandesh_messages', 'niriksha_incident_reports'].includes(table))
  for (const table of staffOnly) {
    assert.deepEqual(await selectAs(otherVictim, table), [], `${table} is hidden from citizens`)
  }
  // Memberships: only their own report's.
  const memberships = await selectAs(victim, 'niriksha_incident_reports')
  assert.ok(memberships.every((m) => m.report_id === ownReport))
  // Profiles: only their own.
  const profiles = await selectAs(victim, 'user_profiles')
  assert.deepEqual(profiles.map((p) => p.id), [victim])
  const { error } = await t.rpc(victim, 'get_medha_incidents')
  assert.ok(error, 'the incident RPC refuses citizens')
})

test('every RPC the workspace calls refuses citizens', async () => {
  const dummy = {
    get_medha_incidents: {},
    refresh_medha_analyses: { p_report_ids: `{${ownReport}}` },
    record_medha_review: { p_report_id: ownReport, p_action: 'verified', p_note: 'Trying as a citizen' },
    record_medha_priority_override: { p_report_id: ownReport, p_override_priority: 'critical', p_reason: 'Trying as a citizen' },
    niriksha_confirm_match: { p_candidate_id: 1, p_note: 'Trying as a citizen' },
    niriksha_reject_match: { p_candidate_id: 1, p_note: 'Trying as a citizen' },
    niriksha_unlink_report: { p_report_id: ownReport, p_reason: 'Trying as a citizen' },
    niriksha_replace_primary: { p_incident_id: 'INC-0001', p_report_id: ownReport, p_reason: 'Trying as a citizen' },
    niriksha_set_incident_priority: { p_incident_id: 'INC-0001', p_priority: 'critical', p_reason: 'Trying as a citizen' },
    admin_list_helper_requests: {},
    admin_review_helper_request: { p_request_id: '00000000-0000-0000-0000-000000000000', p_decision: 'approved', p_review_note: null },
    ops_situation_summary: { p_mode: 'live_demo', p_replay_run_id: null },
    ops_system_health: {},
    ops_field_activity: { p_limit: 300 },
    ops_unverified_report_ids: {},
    ops_reports_without_incident: { p_dataset_mode: 'live_demo' },
    ops_incident_history: { p_incident: 'INC-0001' },
    ops_notified_messages: {},
    ops_refresh_incident_picture: { p_incident: 'INC-0001' },
    niriksha_candidate_comparison: { p_candidate_id: 1 },
    niriksha_candidate_clarifications: { p_candidate_id: 1 },
    niriksha_calibration_report: {},
    niriksha_threshold_proposal: {},
    niriksha_quiet_area_checkins: { p_area_id: 1 },
    niriksha_close_quiet_area: { p_area_id: 1, p_reason: 'citizen trying to close' },
    set_quiet_area_wait: { p_minutes: 5, p_reason: 'citizen trying to change' },
    ops_dismiss_report: { p_idempotency_key: 'citizen-dismiss-0001', p_report_id: ownReport, p_category: 'test_record', p_reason: 'Trying as a citizen', p_dataset_mode: 'live_demo' },
  }
  assert.deepEqual(rpcs, Object.keys(dummy).sort(), 'the test covers exactly the RPCs the workspace calls')
  for (const [name, args] of Object.entries(dummy)) {
    const { data, error } = await t.rpc(victim, name, args)
    const refused = Boolean(error) || data?.ok === false
    assert.ok(refused, `${name} must refuse a citizen (got ${JSON.stringify(data)})`)
  }
  // Nothing changed for the citizen's report.
  const [row] = await t.query('select verification_status, status::text as status from public.sanket_reports where id = $1', [ownReport])
  assert.equal(row.verification_status, 'unverified')
  assert.notEqual(row.status, 'closed', 'a citizen cannot dismiss a report')
  assert.equal((await t.query('select count(*)::int as n from public.medha_priority_overrides'))[0].n, 0)
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_incident_priority_overrides'))[0].n, 0)
})

test('helpers can use the workspace decisions; administration RPCs stay admin-only', async () => {
  const [{ incident_id: incident }] = await t.query('select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [ownReport])
  const set = await t.rpc(helper, 'niriksha_set_incident_priority', { p_incident_id: incident, p_priority: 'critical', p_reason: 'Helper confirmed the water level' })
  assert.equal(set.error, null)
  assert.equal(set.data.ok, true, JSON.stringify(set.data))
  const review = await t.rpc(helper, 'record_medha_review', { p_report_id: ownReport, p_action: 'verified', p_note: 'Verified by phone call' })
  assert.equal(review.error, null)
  const helperAdmin = await t.rpc(helper, 'admin_list_helper_requests')
  assert.ok(helperAdmin.error || helperAdmin.data?.ok === false, 'helpers cannot list access requests')
  const asAdmin = await t.rpc(adminUser, 'admin_list_helper_requests')
  assert.equal(asAdmin.error, null)
})

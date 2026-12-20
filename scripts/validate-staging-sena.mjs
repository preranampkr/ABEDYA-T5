// SENA Phase 1A validation against a linked Supabase STAGING project.
//
// Creates labelled test accounts ([STG] names, *@abhedya-staging.test) and fixtures
// ([STAGING TEST] reports, UNIT-STGTEST-* units), then exercises the SENA RPCs, two
// concurrent sessions, and the local /api/sena handler against the staging database.
// Writes test data to the target project. Prints no secrets; account passwords go to
// the git-ignored .env.staging-accounts.
//
// Usage (PowerShell, repo root, after `npx.cmd supabase link --project-ref <ref>`):
//   $env:CONFIRM_STAGING_REF = '<staging ref>'; node scripts/validate-staging-sena.mjs
// See supabase/SENA_DISPATCH.md.
import { execSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const refFile = `${REPO}/supabase/.temp/project-ref`
if (!existsSync(refFile)) {
  console.error('This repository is not linked. Run `npx supabase link --project-ref <staging ref>` from the repo root.')
  process.exit(2)
}
const REF = readFileSync(refFile, 'utf8').trim()
if (process.env.CONFIRM_STAGING_REF !== REF) {
  console.error(`Linked project is ${REF}. This script writes test data; set CONFIRM_STAGING_REF=${REF} to confirm it is staging.`)
  process.exit(2)
}
const URL_ = `https://${REF}.supabase.co`

// --- keys, kept in memory only -------------------------------------------------
const raw = execSync(`npx supabase projects api-keys --project-ref ${REF} --reveal --output-format json`, {
  cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
})
const keysPayload = JSON.parse(raw.slice(raw.indexOf('{')))
const projectName = keysPayload.target?.project_name ?? ''
if (!/staging/i.test(projectName)) {
  console.error(`Refusing to run: project "${projectName}" (${REF}) is not named as a staging project.`)
  process.exit(2)
}
console.log(`Target: ${projectName} (${REF})`)
const keys = keysPayload.keys
const ANON = keys.find((k) => k.name === 'anon').api_key
const SERVICE = keys.find((k) => k.name === 'service_role').api_key
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(URL_, SERVICE, opts)

const results = []
function check(name, pass, detail = '') {
  results.push({ name, pass: Boolean(pass), detail })
}

// --- accounts -------------------------------------------------------------------
const accounts = {
  citizen: { email: 'stg-citizen@abhedya-staging.test', name: '[STG] Citizen' },
  admin: { email: 'stg-admin@abhedya-staging.test', name: '[STG] Admin' },
  helperA: { email: 'stg-helper-a@abhedya-staging.test', name: '[STG] Helper A', helper: true },
  helperB: { email: 'stg-helper-b@abhedya-staging.test', name: '[STG] Helper B', helper: true },
  suspended: { email: 'stg-helper-suspended@abhedya-staging.test', name: '[STG] Suspended Helper', helper: true },
}

const { data: existing, error: listErr } = await service.auth.admin.listUsers({ perPage: 1000 })
if (listErr) throw new Error(`listUsers: ${listErr.message}`)
for (const [key, acct] of Object.entries(accounts)) {
  acct.password = randomBytes(18).toString('base64url')
  const found = existing.users.find((u) => u.email === acct.email)
  if (found) {
    acct.id = found.id
    const { error } = await service.auth.admin.updateUserById(found.id, { password: acct.password })
    if (error) throw new Error(`reset ${key}: ${error.message}`)
    continue
  }
  const metadata = acct.helper
    ? { display_name: acct.name, requested_role: 'helper', organization: 'ABHEDYA staging test',
        application_details: 'Staging-only account for SENA Phase 1A validation.' }
    : { display_name: acct.name }
  const { data, error } = await service.auth.admin.createUser({
    email: acct.email, password: acct.password, email_confirm: true, user_metadata: metadata,
  })
  if (error) throw new Error(`create ${key}: ${error.message}`)
  acct.id = data.user.id
}

writeFileSync(`${REPO}/.env.staging-accounts`,
  '# Staging-only test accounts for ABEDYA-T5 Staging. Git-ignored. Do not reuse elsewhere.\n' +
  Object.entries(accounts).map(([k, a]) =>
    `STG_${k.toUpperCase()}_EMAIL=${a.email}\nSTG_${k.toUpperCase()}_PASSWORD=${a.password}`).join('\n') + '\n')

async function profile(id) {
  const { data, error } = await service.from('user_profiles').select('role, account_status').eq('id', id).single()
  if (error) throw new Error(`profile: ${error.message}`)
  return data
}

// Admin through the trusted service-role path.
if ((await profile(accounts.admin.id)).role !== 'admin') {
  const { error } = await service.rpc('provision_admin', { p_user_id: accounts.admin.id })
  if (error) throw new Error(`provision_admin: ${error.message}`)
}

async function signIn(acct) {
  const client = createClient(URL_, ANON, opts)
  const { data, error } = await client.auth.signInWithPassword({ email: acct.email, password: acct.password })
  if (error) throw new Error(`sign in ${acct.email}: ${error.message}`)
  acct.token = data.session.access_token
  return client
}
const adminClient = await signIn(accounts.admin)

// Helpers approved by the admin through the normal review RPC.
for (const key of ['helperA', 'helperB', 'suspended']) {
  const acct = accounts[key]
  const p = await profile(acct.id)
  if (p.role === 'victim') {
    const { data: reqs, error } = await service.from('helper_access_requests')
      .select('id').eq('user_id', acct.id).eq('status', 'pending')
    if (error) throw new Error(`requests: ${error.message}`)
    if (!reqs.length) throw new Error(`no pending helper application for ${key}`)
    const { error: reviewErr } = await adminClient.rpc('admin_review_helper_request', {
      p_request_id: reqs[0].id, p_decision: 'approved', p_review_note: 'Staging test helper',
    })
    if (reviewErr) throw new Error(`approve ${key}: ${reviewErr.message}`)
  }
}
const { error: suspendErr } = await service.from('user_profiles')
  .update({ account_status: 'suspended' }).eq('id', accounts.suspended.id)
if (suspendErr) throw new Error(`suspend: ${suspendErr.message}`)

check('accounts: admin provisioned', (await profile(accounts.admin.id)).role === 'admin')
check('accounts: helper A active', JSON.stringify(await profile(accounts.helperA.id)) === '{"role":"helper","account_status":"active"}')
check('accounts: helper B active', JSON.stringify(await profile(accounts.helperB.id)) === '{"role":"helper","account_status":"active"}')
check('accounts: suspended helper', (await profile(accounts.suspended.id)).account_status === 'suspended')

const citizen = await signIn(accounts.citizen)
const helperA = await signIn(accounts.helperA)
const helperB = await signIn(accounts.helperB)
const suspended = await signIn(accounts.suspended)
const anonClient = createClient(URL_, ANON, opts)

// --- fixtures -------------------------------------------------------------------
const runTag = new Date().toISOString().slice(0, 19)
async function newReport(label) {
  const { data, error } = await citizen.rpc('create_sanket_report', { p_report: {
    reportType: 'sos', category: 'flooding', urgency: 'high',
    location: { label: 'Staging test locality', locality: 'Kundapura', taluk: 'Kundapura', district: 'Udupi' },
    assistanceNeeds: ['rescue'],
    summary: `[STAGING TEST] SENA validation ${label} ${runTag}`,
    details: 'Synthetic staging-only report for SENA Phase 1A validation.',
    reporter: { name: 'Staging Test', phone: '+910000000000', contactPreference: 'none' },
  } })
  if (error) throw new Error(`create report: ${error.message}`)
  return data
}
async function verified(label) {
  const id = await newReport(label)
  const { error } = await helperA.rpc('record_medha_review', { p_report_id: id, p_action: 'verified', p_note: 'Staging test verification' })
  if (error) throw new Error(`verify: ${error.message}`)
  return id
}
let unitSeq = 0
async function newUnit() {
  const id = `UNIT-STGTEST-${Date.now().toString(36)}-${++unitSeq}`
  const loc = { label: 'Staging test base', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi' }
  const { error } = await service.from('sena_response_units').insert({
    id, name: `[STAGING TEST] Unit ${unitSeq}`, agency: 'Volunteer Corps', call_sign: `STG-${unitSeq}`,
    leader: 'Staging Test', phone: '+910000000000', personnel_count: 2, status: 'available',
    capabilities: ['evacuation'], base_location: loc, current_location: loc,
  })
  if (error) throw new Error(`unit: ${error.message}`)
  return id
}
async function unitState(id) {
  const { data } = await service.from('sena_response_units').select('status, assigned_incident_id').eq('id', id).single()
  return data
}
const commit = (client, incident, unit, brief = 'Staging test dispatch') =>
  client.rpc('sena_commit_assignment', { p_incident_id: incident, p_unit_id: unit, p_priority: 'high', p_mission_brief: brief })

// --- RPC checks -----------------------------------------------------------------
const r1 = await verified('r1'); const r2 = await verified('r2')
const u1 = await newUnit(); const u2 = await newUnit()

let res = await commit(helperA, r1, u1)
check('commit: success', res.data?.ok === true && res.data.order.status === 'dispatched', res.error?.message ?? res.data?.code)
const firstOrder = res.data?.order?.id
check('commit: dispatcher name from profile', res.data?.order?.assigned_by === '[STG] Helper A', res.data?.order?.assigned_by)
check('commit: unit deployed', JSON.stringify(await unitState(u1)) === JSON.stringify({ status: 'deployed', assigned_incident_id: r1 }))
const { data: audit } = await service.from('audit_records').select('id').eq('action', 'sena_unit_dispatched').eq('entity_id', firstOrder)
check('commit: audit record written', audit?.length === 1)

res = await commit(helperA, r2, u1)
check('commit: deployed unit refused', res.data?.code === 'unit_unavailable', res.data?.code)
res = await commit(helperA, r1, u2)
check('commit: duplicate incident refused', res.data?.code === 'incident_already_dispatched', res.data?.code)
res = await commit(helperA, 'SNK-NOPE', u2)
check('commit: unknown incident', res.data?.code === 'incident_not_found', res.data?.code)
const unverified = await newReport('unverified')
res = await commit(helperA, unverified, u2)
check('commit: unverified incident', res.data?.code === 'incident_not_eligible', res.data?.code)
res = await commit(citizen, r2, u2)
check('commit: citizen forbidden', res.data?.code === 'forbidden', res.data?.code)
res = await commit(suspended, r2, u2)
check('commit: suspended helper forbidden', res.data?.code === 'forbidden', res.data?.code)
res = await commit(anonClient, r2, u2)
check('commit: anon cannot execute', Boolean(res.error), res.error?.code)
const direct = await helperA.from('sena_dispatch_orders').insert({
  id: `DSP-DIRECT-${unitSeq}`, incident_id: r2, unit_id: u2, unit_name: 'x', priority: 'high', mission_brief: 'direct', assigned_by: 'x',
})
check('rls: helper cannot insert orders directly', Boolean(direct.error), direct.error?.code)
const directUnit = await helperA.from('sena_response_units').update({ status: 'rest' }).eq('id', u2).select()
check('rls: helper cannot update units directly', Boolean(directUnit.error) || directUnit.data?.length === 0, directUnit.error?.code ?? 'no rows')
check('commit: refused calls left unit 2 free', (await unitState(u2)).status === 'available')

// Reassignment
const reassign = (client, expected, unit, reason) => client.rpc('sena_reassign_unit', {
  p_incident_id: r1, p_expected_order_id: expected, p_new_unit_id: unit, p_reason: reason,
})
res = await reassign(helperA, firstOrder, u2, 'short')
check('reassign: needs approval reason', res.data?.code === 'approval_required', res.data?.code)
res = await reassign(helperA, 'DSP-STALE', u2, 'Original unit stuck behind landslide')
check('reassign: stale order refused', res.data?.code === 'stale_order', res.data?.code)
res = await reassign(helperA, firstOrder, u2, 'Original unit stuck behind landslide')
check('reassign: success', res.data?.ok === true && res.data.previousOrder.status === 'reassigned'
  && res.data.previousOrder.superseded_by === res.data.order.id, res.error?.message ?? res.data?.code)
check('reassign: old unit released', (await unitState(u1)).status === 'available')
check('reassign: new unit deployed', (await unitState(u2)).assigned_incident_id === r1)
const { data: hist } = await service.from('sena_dispatch_orders').select('id, status').eq('incident_id', r1)
check('reassign: history preserved', hist?.length === 2 && hist.some((o) => o.status === 'reassigned'))

// Real concurrency: two helpers, two sessions, same unit, at the same moment.
let raceRounds = 0, raceOk = 0
let spare = await verified('race-seed')
for (let round = 1; round <= 5; round++) {
  const x = await verified(`race-${round}`)
  const unit = await newUnit()
  const [a, b] = await Promise.all([commit(helperA, x, unit), commit(helperB, spare, unit)])
  const wins = [a, b].filter((r) => r.data?.ok === true)
  const losses = [a, b].filter((r) => r.data?.code === 'unit_unavailable')
  const { data: active } = await service.from('sena_dispatch_orders').select('id').eq('unit_id', unit).neq('status', 'resolved').neq('status', 'reassigned')
  raceRounds++
  if (wins.length === 1 && losses.length === 1 && active.length === 1) raceOk++
  // The loser's incident is still undispatched; reuse it next round.
  spare = a.data?.ok ? spare : x
}
check('race: exactly one winner per unit', raceOk === raceRounds, `${raceOk}/${raceRounds} rounds`)

// --- API handler (local code, staging database) ----------------------------------
process.env.SUPABASE_URL = URL_
process.env.SUPABASE_ANON_KEY = ANON
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE
const { default: senaHandler } = await import(pathToFileURL(`${REPO}/api/sena/index.ts`).href)
async function api(method, token, body) {
  const req = new EventEmitter()
  req.method = method; req.url = '/api/sena'
  req.headers = { host: 'localhost', authorization: `Bearer ${token}` }
  if (body) req.body = body
  let out = ''
  const res = { statusCode: 200, setHeader() {}, end(c) { if (c) out += c } }
  await senaHandler(req, res)
  return { status: res.statusCode, body: JSON.parse(out || '{}') }
}
const r3 = await verified('api'); const u3 = await newUnit()
let a = await api('POST', accounts.helperA.token, { action: 'dispatch', incidentId: r3, unitId: u3, priority: 'medium', missionBrief: 'API staging test' })
check('api: dispatch 201', a.status === 201 && a.body.order?.unitId === u3, `${a.status} ${a.body.code ?? ''}`)
async function reportStatus(id) {
  const { data } = await service.from('sanket_reports').select('status').eq('id', id).single()
  return data?.status
}
check('api: SANKET report moved to in_progress', a.body.incidentStatus === 'in_progress' && (await reportStatus(r3)) === 'in_progress'
  && a.body.warnings?.length === 0, `${a.body.incidentStatus} ${JSON.stringify(a.body.warnings)}`)
a = await api('POST', accounts.helperA.token, { action: 'dispatch', incidentId: r3, unitId: await newUnit(), priority: 'medium', missionBrief: 'dup' })
check('api: duplicate 409', a.status === 409 && a.body.code === 'incident_already_dispatched', `${a.status} ${a.body.code}`)
a = await api('GET', accounts.helperA.token)
check('api: GET lists order and history', a.status === 200 && a.body.dispatches.some((o) => o.incidentId === r3)
  && a.body.reassignedDispatches.some((o) => o.incidentId === r1), `${a.status}`)
a = await api('PATCH', accounts.helperA.token, { incidentId: r3, status: 'resolved', note: 'Staging test resolved' })
check('api: resolve releases unit', a.status === 200 && (await unitState(u3)).status === 'available', `${a.status} ${a.body.code ?? ''}`)
check('api: resolve resolves SANKET report', a.body.incidentStatus === 'resolved' && (await reportStatus(r3)) === 'resolved', `${a.body.incidentStatus}`)
a = await api('POST', accounts.citizen.token, { action: 'dispatch', incidentId: r3, unitId: u3, priority: 'high', missionBrief: 'x' })
check('api: citizen 403', a.status === 403, `${a.status}`)

// --- report --------------------------------------------------------------------
const failed = results.filter((r) => !r.pass)
for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`)
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Run tag: ${runTag}`)
process.exit(failed.length ? 1 : 0)

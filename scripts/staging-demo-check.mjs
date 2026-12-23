// Staging rehearsal of the whole ABHEDYA demo with ONE "[STG]" test report (QA dataset only).
//
// It creates staging records (a test report, its incident, a dispatch of a test unit, decisions,
// in-app notifications) and needs the staging worker running, so run it only with approval:
//   ABH_ANON=<staging anon key> node scripts/staging-demo-check.mjs --confirm-staging
// Accounts come from .env.staging-accounts (git-ignored). Nothing is printed from them.
// Afterwards, close the record with the Command Centre's dismissal or leave it as a hidden test record.
if (!process.argv.includes('--confirm-staging')) {
  console.error('This creates staging test records. Re-run with --confirm-staging once approved.')
  process.exit(2)
}
if (!process.env.ABH_ANON) { console.error('Set ABH_ANON to the staging anon (public) key.'); process.exit(2) }
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
const B = process.env.ABHEDYA_PREVIEW_URL || 'https://abedya-t5-git-feat-autonomous-agents-beta-aeda.vercel.app'
const URL_ = process.env.ABHEDYA_SUPABASE_URL || 'https://gylmxcpjuxnbvhfiadrd.supabase.co'
const MODE = 'qa'
const RUN = `e2e-${Date.now().toString(36)}`
const acc = Object.fromEntries(readFileSync(new URL('../.env.staging-accounts', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^STG_/.test(l)).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }))
const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`) }
async function signIn(prefix) {
  const c = createClient(URL_, process.env.ABH_ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await c.auth.signInWithPassword({ email: acc[`${prefix}_EMAIL`], password: acc[`${prefix}_PASSWORD`] })
  if (error) throw new Error(`${prefix} sign-in failed`)
  return { c, token: data.session.access_token, id: data.user.id }
}
async function api(token, method, path, body, key) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  if (key) headers['Idempotency-Key'] = key
  const r = await fetch(B + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) })
  let j = {}; try { j = await r.json() } catch {}
  return { status: r.status, body: j }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const admin = await signIn('STG_ADMIN')
const citizen = await signIn('STG_CITIZEN')
const helper = await signIn('STG_HELPERA')
async function idle(label) {
  for (let i = 0; i < 60; i++) {
    const { data } = await admin.c.from('agent_tasks').select('id').in('status', ['pending', 'running'])
    if (data && data.length === 0) return
    await sleep(2000)
  }
  console.log(`WARNING: worker still busy after ${label}`)
}
let reportId
const actions = async () => (await admin.c.from('agent_actions').select('id, agent, action_type, status, args, rationale, decision_reason').eq('target_id', reportId).order('created_at')).data ?? []
const waiting = async () => (await actions()).filter((a) => ['awaiting_approval', 'escalated'].includes(a.status))
async function decide(a, decision, reason) {
  const r = await api(admin.token, 'POST', '/api/agents', { operation: 'decide', actionId: a.id, decision, reason, datasetMode: MODE }, `${RUN}-d-${a.id}`)
  const { data: after } = await admin.c.from('agent_actions').select('status').eq('id', a.id).single()
  return { http: r.status, status: after?.status }
}
const figuresLive = async () => (await admin.c.rpc('ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })).data?.incidents
const liveBefore = await figuresLive()

// 1. Report
const sent = await api(citizen.token, 'POST', '/api/companion', { action: 'report', report: {
  reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue', 'evacuation'],
  summary: `[STG] End-to-end check: water rising at Hoode ${RUN}`,
  details: '[STG] Controlled staging test, not a real emergency. Three people on the first floor.',
  location: { label: 'Hoode beach road', locality: 'Hoode', taluk: 'Udupi', district: 'Udupi', latitude: 13.4140, longitude: 74.6930, source: 'manual' },
  reportedImpacts: { peopleTrapped: 3, peopleAffected: 3 },
  reporter: { name: '[STG] Test Citizen', phone: '+919000000077', contactPreference: 'phone' } } }, `${RUN}-report`)
reportId = sent.body.reportId
check('[STG] report stored as a test record', sent.status === 201 && sent.body.dataset === 'test_fixture', `${sent.status} ${reportId} ${sent.body.dataset}`)
await idle('report')

// 2. NIRIKSHA grouping
let w = await waiting()
const group = w.find((a) => a.action_type === 'niriksha.consolidate_report')
check('NIRIKSHA proposed grouping (waiting for a person)', !!group, group?.args?.decision)
if (group) check('grouping approved and executed', (await decide(group, 'approve', '[STG] run: group the report')).status === 'executed')
const { data: mem } = await admin.c.from('niriksha_incident_reports').select('incident_id').eq('report_id', reportId).is('ended_at', null).maybeSingle()
const incidentId = mem?.incident_id
check('incident created', !!incidentId, incidentId)
await idle('grouping')

// 3. TATPAR assessment
w = await waiting()
const assess = w.find((a) => a.action_type === 'tatpar.assess_incident')
check('TATPAR proposed its assessment', !!assess)
if (assess) check('assessment approved and executed', (await decide(assess, 'approve', '[STG] run: compute priority')).status === 'executed')
await idle('assessment')

// 4. Person verifies; the stale TATPAR verify proposal must be cancelled
w = await waiting()
const verifyProposal = w.find((a) => a.action_type === 'tatpar.verify_incident')
for (const to of ['incoming', 'under_review']) await admin.c.rpc('transition_sanket_report', { p_report_id: reportId, p_to_status: to })
const v = await admin.c.rpc('record_medha_review', { p_report_id: reportId, p_action: 'verified', p_note: '[STG] run: verified by the staging administrator' })
check('report verified by a person', !v.error, v.error?.message)
if (verifyProposal) {
  const { data: vp } = await admin.c.from('agent_actions').select('status, decision_reason').eq('id', verifyProposal.id).single()
  check('stale TATPAR verify proposal cancelled automatically', vp.status === 'cancelled', `${vp.status}: ${vp.decision_reason}`)
} else check('stale TATPAR verify proposal cancelled automatically', true, 'no verify proposal was made this time')
await idle('verification')

// 5. RAKSHA dispatch proposal must use a test unit
w = await waiting()
const dispatch = w.find((a) => a.action_type === 'raksha.dispatch_unit')
check('RAKSHA proposed a dispatch', !!dispatch)
check('RAKSHA proposed a TEST unit for a test report', String(dispatch?.args?.unitId ?? '').startsWith('UNIT-STGTEST-'), dispatch?.args?.unitId)
if (dispatch && String(dispatch.args.unitId).startsWith('UNIT-STGTEST-')) check('dispatch approved and executed', (await decide(dispatch, 'approve', '[STG] run: dispatch approved')).status === 'executed')
const { data: order } = await admin.c.from('sena_dispatch_orders').select('id, unit_id, status').eq('incident_id', reportId).maybeSingle()
check('dispatch order created with the proposed unit', order?.unit_id === dispatch?.args?.unitId, order?.id)
await idle('dispatch')

// 6. Responder
const open = await api(helper.token, 'GET', `/api/companion?view=open-incidents&mode=${MODE}`)
check('responder sees it under available incidents (QA)', open.body.incidents?.some((i) => i.reportId === reportId))
const claim = await api(helper.token, 'POST', '/api/companion', { action: 'claim', reportId, datasetMode: MODE }, `${RUN}-claim`)
check('responder claimed it', claim.status === 201, String(claim.status))
const fu = (k, extra) => api(helper.token, 'POST', '/api/companion', { action: 'field_update', incidentId: reportId, expectedOrderId: order.id, datasetMode: MODE, ...extra }, `${RUN}-${k}`)
check('en route', (await fu('enroute', { status: 'en_route' })).status === 201)
check('blocked with a note', (await fu('blocked', { status: 'blocked', note: '[STG] Beach road flooded near the temple, taking the inland road' })).status === 201)
await idle('blocked')

// 7. Field-aware TATPAR + RAKSHA review
w = await waiting()
const reassess = w.find((a) => a.action_type === 'tatpar.assess_incident' && a.args?.fieldStatus === 'blocked')
check('TATPAR proposed a field-aware reassessment', !!reassess, reassess?.rationale?.slice(0, 160))
const review = w.find((a) => a.action_type === 'raksha.review_response')
check('RAKSHA escalated the blocked team for review', !!review)
const { data: before } = await admin.c.rpc('get_medha_incidents')
const scoreBefore = before?.find((r) => r.id === reportId)?.analysis?.score
if (reassess) check('reassessment approved and executed', (await decide(reassess, 'approve', '[STG] run: the team cannot reach them')).status === 'executed')
const { data: afterR } = await admin.c.rpc('get_medha_incidents')
const an = afterR?.find((r) => r.id === reportId)?.analysis
check('stored assessment now includes the blocked-team evidence', an?.factors?.some((f) => f.key === 'field-blocked') && an?.algorithmVersion === 'medha-rules-v2', `score ${scoreBefore} -> ${an?.score}, ${an?.algorithmVersion}`)
if (review) check('RAKSHA review acknowledged; order unchanged', (await decide(review, 'approve', '[STG] run: detour, no reassignment')).status === 'executed'
  && (await admin.c.from('sena_dispatch_orders').select('status').eq('id', order.id).single()).data?.status === 'en_route')
await idle('decisions')

// 8. Arrive, then close the test dispatch without recording a rescue
check('on scene', (await fu('onscene', { status: 'on_scene' })).status === 201)
const resolved = await api(admin.token, 'PATCH', '/api/sena', { incidentId: reportId, status: 'resolved', note: '[STG] test closed by the administrator; no rescue took place', expectedOrderId: order.id })
check('test dispatch resolved by the administrator (no rescue recorded)', resolved.status === 200, String(resolved.status))
await idle('resolution')

// 9. SANDESH drafts: approve (in-app only) so the citizen's inbox receives them
w = await waiting()
const sandesh = w.filter((a) => a.agent === 'SANDESH')
check('SANDESH drafted citizen updates (waiting for a person)', sandesh.length > 0, `${sandesh.length}`)
for (const a of sandesh) await decide(a, 'approve', '[STG] run: in-app update to the test citizen')
await idle('sandesh')
const left = await waiting()
for (const a of left.filter((x) => x.agent === 'SANDESH')) await decide(a, 'approve', '[STG] run: in-app update to the test citizen')

// 10. Citizen inbox, picture, figures
const inbox = await api(citizen.token, 'GET', '/api/companion?view=notifications')
const kinds = (inbox.body.notifications?.items ?? []).filter((n) => n.reportId === reportId).map((n) => n.kind).reverse()
check('citizen notifications in order', ['report_received', 'under_review', 'team_assigned', 'team_on_the_way', 'responder_update', 'incident_resolved'].every((k) => kinds.includes(k)), kinds.join(', '))
check('approved SANDESH message reached the inbox', kinds.includes('team_message'))
check('responder note not shown to the citizen', !JSON.stringify(inbox.body).includes('inland road'))
const helperInbox = await api(helper.token, 'GET', '/api/companion?view=notifications')
check('a responder cannot read citizen inboxes', helperInbox.status === 403, String(helperInbox.status))
const { data: pics } = await admin.c.from('niriksha_incident_pictures').select('cause, picture').eq('incident_id', incidentId).order('id')
check('incident picture history recorded', (pics ?? []).length >= 2, (pics ?? []).map((p) => p.cause).join(', '))
const pic = pics?.at(-1)?.picture
check('picture summary states only reported facts', /^1 report from 1 reporter about flooding in Hoode\. 3 people reported trapped\./.test(pic?.summary ?? ''), pic?.summary)
const liveAfter = await figuresLive()
check('live Command Centre figures untouched', JSON.stringify(liveBefore) === JSON.stringify(liveAfter), `${liveAfter?.open} open`)
check('nothing left waiting for this report', (await waiting()).length === 0, (await waiting()).map((a) => a.action_type).join(', '))
console.log(JSON.stringify({ RUN, reportId, incidentId, orderId: order?.id, unit: order?.unit_id, passed: results.filter(Boolean).length, failed: results.filter((x) => !x).length }))
process.exitCode = results.every(Boolean) ? 0 : 1
for (const c of [admin.c, citizen.c, helper.c]) await c.auth.signOut()

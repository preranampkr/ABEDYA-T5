// Citizen in-app notifications (20261227000100): recorded by the database from real status
// changes, one per event and citizen, visible only to that citizen, consistent with what the
// Command Centre sees; no SMS or email is involved.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { createCompanionHandler } from '../api/companion/index.ts'

let t
let admin
let helper
let otherCitizen

const KOTA = { label: 'Near the temple', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.5232, longitude: 74.7069 }
const draft = (summary, overrides = {}) => ({
  reportType: 'sos', category: 'flooding', urgency: 'high', location: KOTA, assistanceNeeds: ['rescue'], summary,
  details: 'Three people on the first floor.', reporter: { name: 'Reporter', phone: '+919000000123', contactPreference: 'phone' }, ...overrides,
})
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}
const inbox = async (userId) => ok(userId, 'companion_my_notifications', { p_limit: 50 })
const kinds = (feed) => feed.items.map((n) => n.kind).reverse()
let k = 0
const field = (x, status, extra = {}) => ok(helper, 'ops_field_update', {
  p_idempotency_key: `notif-key-nf-${++k}`, p_incident_id: x.report, p_expected_order_id: x.orderId, p_status: status, p_note: null,
  p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...extra,
})

/** An anonymous public report, grouped into an incident, reviewed, verified and dispatched. */
async function dispatchedReport(owner, summary, location = KOTA) {
  const sent = await ok(owner, 'ops_submit_report', { p_idempotency_key: `notif-key-ns-${++k}`, p_report: draft(summary, { location }), p_simulation_run_id: null })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [sent.reportId])
  assert.equal(r.ok, true, JSON.stringify(r))
  await t.moveReportToReview(admin, sent.reportId)
  await t.verifyReport(admin, sent.reportId)
  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: `notif-key-nd-${sent.reportId}`, p_incident_id: sent.reportId, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Boat rescue', p_dataset_mode: 'live_demo' })
  assert.equal(d.ok, true, JSON.stringify(d))
  const c = await ok(helper, 'companion_claim_incident', { p_idempotency_key: `notif-key-nc-${sent.reportId}`, p_report_id: sent.reportId, p_dataset_mode: 'live_demo' })
  assert.equal(c.ok, true, JSON.stringify(c))
  return { report: sent.reportId, orderId: d.order.id, incidentId: r.incidentId }
}

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Inbox Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
  otherCitizen = await t.createUser({ role: 'victim', displayName: 'Someone Else' })
})
after(async () => t?.db.close())

test('a report produces one notification per real status change, from received to resolved', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const x = await dispatchedReport(citizen, 'Water rising inside the house')
  await field(x, 'en_route')
  await field(x, 'blocked', { p_note: 'Private responder note: bridge at Kota collapsed' })
  await field(x, 'on_scene')
  await field(x, 'rescued', { p_rescued_count: 3 })

  const feed = await inbox(citizen)
  assert.deepEqual(kinds(feed), ['report_received', 'under_review', 'team_assigned', 'team_on_the_way', 'responder_update', 'responder_update', 'incident_resolved'])
  assert.equal(feed.unread, 7)
  for (const n of feed.items) {
    assert.equal(n.reportId, x.report)
    assert.ok(n.createdAt)
    assert.equal(n.readAt, null)
  }
  const assigned = feed.items.find((n) => n.kind === 'team_assigned')
  assert.equal(assigned.incidentId, x.incidentId, 'incident reference')
  assert.match(assigned.body, /SDRF/)
  assert.ok(!JSON.stringify(feed).includes('Private responder note'), 'responder notes are never shown to citizens')
  assert.equal(feed.items.filter((n) => n.kind === 'incident_resolved').length, 1, 'resolved once, though the order and the report both changed')

  // Consistency with the Companion tracker and the Command Centre order.
  const [mine] = (await ok(citizen, 'companion_my_reports', {})).filter((r) => r.id === x.report)
  const [order] = await t.query('select status from public.sena_dispatch_orders where id = $1', [x.orderId])
  assert.equal(mine.response.stage, order.status)
  assert.equal(mine.status, 'resolved')
})

test("a citizen only ever sees and changes their own notifications", async () => {
  const citizen = await t.createUser({ anonymous: true })
  const x = await dispatchedReport(citizen, 'Family stuck on the roof', { ...KOTA, locality: 'Saligrama', latitude: 13.70, longitude: 74.60 })
  const mine = await inbox(citizen)
  assert.ok(mine.items.length >= 3)
  const others = await inbox(otherCitizen)
  assert.ok(!others.items.some((n) => n.reportId === x.report), 'another citizen sees nothing about it')
  assert.ok((await t.rpc(helper, 'companion_my_notifications', { p_limit: 10 })).error, 'responders use the Command Centre, not citizen inboxes')
  assert.ok((await t.rpc(null, 'companion_my_notifications', { p_limit: 10 }, 'anon')).error, 'no access without a session')

  const ids = mine.items.map((n) => n.id)
  assert.equal((await ok(otherCitizen, 'companion_mark_notifications_read', { p_ids: `{${ids.join(',')}}` })).marked, 0, "cannot mark someone else's")
  assert.equal((await ok(citizen, 'companion_mark_notifications_read', { p_ids: `{${ids[0]}}` })).marked, 1)
  const after1 = await inbox(citizen)
  assert.equal(after1.unread, mine.unread - 1)
  assert.ok(after1.items.find((n) => n.id === ids[0]).readAt)
  assert.equal((await ok(citizen, 'companion_mark_notifications_read', { p_ids: null })).marked, mine.unread - 1)
  assert.equal((await inbox(citizen)).unread, 0)

  await assert.rejects(t.query(`update public.citizen_notifications set body = 'changed' where id = $1`, [ids[0]]), /Only an unread notification/)
  await assert.rejects(t.query(`delete from public.citizen_notifications where id = $1`, [ids[0]]), /kept/)
})

test('linked reports are told about the shared response with only their own report named', async () => {
  const first = await t.createUser({ anonymous: true })
  const second = await t.createUser({ role: 'victim', displayName: 'Neighbour' })
  const place = { ...KOTA, locality: 'Kodi', latitude: 13.40, longitude: 74.68 }
  const sent2 = await ok(second, 'ops_submit_report', { p_idempotency_key: 'notif-key-nl-2', p_report: draft('Water rising near Kodi school', { location: place }), p_simulation_run_id: null })
  const x = await (async () => {
    const r1 = await ok(first, 'ops_submit_report', { p_idempotency_key: 'notif-key-nl-1', p_report: draft('Water rising near Kodi school', { location: place }), p_simulation_run_id: null })
    const [{ r }] = await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null) as r`, [r1.reportId])
    const plan = (await t.query('select public.niriksha_match_report($1) as m', [sent2.reportId]))[0].m
    assert.equal(plan.decision, 'link', JSON.stringify(plan))
    await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'link', $2)`, [sent2.reportId, plan.incidentId])
    await t.moveReportToReview(admin, r1.reportId)
    await t.verifyReport(admin, r1.reportId)
    const unit = await t.createUnit()
    const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: 'notif-key-nl-d', p_incident_id: r1.reportId, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'Boats', p_dataset_mode: 'live_demo' })
    assert.equal(d.ok, true, JSON.stringify(d))
    return { report: r1.reportId, incidentId: r.incidentId }
  })()
  const feed = await inbox(second)
  const assigned = feed.items.find((n) => n.kind === 'team_assigned')
  assert.ok(assigned, 'the linked reporter is told a team was assigned')
  assert.equal(assigned.reportId, sent2.reportId)
  assert.equal(assigned.incidentId, x.incidentId)
  assert.ok(!JSON.stringify(feed).includes(x.report), "the other reporter's report is never named")
})

test('approved SANDESH messages and dismissals appear; simulated reports never notify', async () => {
  const citizen = await t.createUser({ anonymous: true })
  const sent = await ok(citizen, 'ops_submit_report', { p_idempotency_key: 'notif-key-nm-1', p_report: draft('Road flooded near Brahmavar market', { location: { ...KOTA, locality: 'Brahmavar', latitude: 13.43, longitude: 74.74 } }), p_simulation_run_id: null })
  await t.query(`insert into public.sandesh_messages (audience, report_id, body, fact_refs, composed_by, logical_key)
                 values ('citizen', $1, 'ABHEDYA update: your report has been received and assessed as high priority.', '["1"]', 'template', 'sandesh.ack:' || $1)`, [sent.reportId])
  const dismissed = await ok(admin, 'ops_dismiss_report', { p_idempotency_key: 'notif-key-nm-dismiss', p_report_id: sent.reportId, p_category: 'duplicate', p_reason: 'Internal: same family already reported by phone', p_dataset_mode: 'live_demo' })
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed))
  const feed = await inbox(citizen)
  const message = feed.items.find((n) => n.kind === 'team_message')
  assert.equal(message.title, 'Message from the response team')
  const closed = feed.items.find((n) => n.kind === 'report_closed')
  assert.match(closed.body, /closed without sending a team.*another report already covers the same emergency/)
  assert.ok(!closed.body.includes('Internal'), 'the internal reason is not shown')

  const simOwner = await t.createUser({ role: 'victim', displayName: 'Sim Owner' })
  const [{ id: run }] = await t.query(`insert into public.simulation_runs (scenario) values ('Notifications (simulated)') returning id`)
  const simReport = await t.createReport(simOwner)
  await t.query('update public.sanket_reports set simulation_run_id = $2 where id = $1', [simReport, run])
  await t.moveReportToReview(admin, simReport)
  assert.ok(!(await inbox(simOwner)).items.some((n) => n.reportId === simReport && n.kind === 'under_review'), 'no notification for a simulated report')
})

test('the Companion API serves the inbox to citizens only', async () => {
  const citizen = await t.createUser({ anonymous: true })
  await ok(citizen, 'ops_submit_report', { p_idempotency_key: 'notif-key-na-1', p_report: draft('Water at the door', { location: { ...KOTA, locality: 'Hangarakatta', latitude: 13.47, longitude: 74.72 } }), p_simulation_run_id: null })
  const call = async (userId, role, method, url, body) => {
    const handler = createCompanionHandler(async (_req, res, allowed) => {
      if (allowed && !allowed.includes(role)) { res.statusCode = 403; res.end('{}'); return null }
      return { userId, role, displayName: role, db: t.clientFor(userId), adminDb: null }
    })
    const req = new EventEmitter()
    req.method = method; req.url = url; req.headers = { host: 'abhedya.test', authorization: 'Bearer test' }
    if (body) req.body = body
    let raw = ''
    const res = { statusCode: 200, setHeader() {}, end(c) { if (c) raw += String(c) } }
    await handler(req, res)
    return { status: res.statusCode, body: JSON.parse(raw || '{}') }
  }
  const got = await call(citizen, 'victim', 'GET', '/api/companion?view=notifications')
  assert.equal(got.status, 200, JSON.stringify(got.body))
  assert.equal(got.body.notifications.items[0].kind, 'report_received')
  assert.equal((await call(helper, 'helper', 'GET', '/api/companion?view=notifications')).status, 403)
  const marked = await call(citizen, 'victim', 'POST', '/api/companion', { action: 'mark_read', ids: null })
  assert.equal(marked.status, 200, JSON.stringify(marked.body))
  assert.equal(marked.body.result.marked, 1)
  assert.equal((await call(citizen, 'victim', 'POST', '/api/companion', { action: 'mark_read', ids: ['x'] })).status, 400)
})

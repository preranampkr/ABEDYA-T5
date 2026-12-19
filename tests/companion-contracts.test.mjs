// Companion app contracts: idempotent report submission with payload hashes, what a
// citizen may see, helper field updates under locks and leases, supplies versioning,
// dataset-aware NIRIKSHA matching and the two health audiences.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let admin
let helper
let otherHelper
let victim
let neighbour
let stgVictim

const KUNDAPURA = { label: 'Near the bus stand', locality: 'Kundapura', taluk: 'Kundapura', district: 'Udupi', latitude: 13.6269, longitude: 74.6899 }

function draft(overrides = {}) {
  return {
    reportType: 'sos',
    category: 'flooding',
    urgency: 'high',
    location: KUNDAPURA,
    assistanceNeeds: ['rescue'],
    summary: 'Water entering our ground floor',
    details: 'Two elderly people cannot climb the stairs.',
    reporter: { name: 'Companion Citizen', phone: '+919000000001', contactPreference: 'phone' },
    ...overrides,
  }
}

function agentDb() {
  return {
    async rpc(name, args) {
      const converted = Object.fromEntries(Object.entries(args).map(([key, value]) => [
        key, Array.isArray(value) ? `{${value.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',')}}` : value,
      ]))
      const { data, error } = await t.rpc(null, name, converted, 'service_role')
      if (error) throw new Error(`${name}: ${error.message}`)
      return data
    },
  }
}
const runWorker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'companion-worker', log: () => {} })

async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  return data
}

/** A verified live report with a dispatched unit, assigned to `helper`. */
async function dispatchedIncident({ summary = 'Family trapped on the roof', unitName } = {}) {
  const report = await t.createReport(victim, { summary, location: KUNDAPURA })
  // SANKET's own workflow: review, verify, assign a helper, then dispatch.
  await t.moveReportToReview(helper, report)
  await t.verifyReport(helper, report)
  await ok(helper, 'assign_sanket_report', { p_report_id: report, p_helper_id: helper, p_note: 'Taking this one' })
  const unit = await t.createUnit({ name: unitName })
  const dispatch = await ok(helper, 'ops_dispatch', {
    p_idempotency_key: `dispatch-${report}`, p_incident_id: report, p_unit_id: unit,
    p_priority: 'high', p_mission_brief: 'Evacuate', p_dataset_mode: 'live_demo',
  })
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  return { report, unit, orderId: dispatch.order.id }
}

const field = (userId, key, args) => ok(userId, 'ops_field_update', {
  p_idempotency_key: key, p_note: null, p_rescued_count: null, p_supplies: null,
  p_expected_supplies_version: null, p_dataset_mode: 'live_demo', ...args,
})

before(async () => {
  t = await createTestDb()
  admin = await t.createUser({ role: 'admin', displayName: 'Companion Admin' })
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Ravi' })
  otherHelper = await t.createUser({ role: 'helper', displayName: 'Helper Meena' })
  victim = await t.createUser({ role: 'victim', displayName: 'Citizen Asha' })
  neighbour = await t.createUser({ role: 'victim', displayName: 'Citizen Neighbour' })
  stgVictim = await t.createUser({ role: 'victim', displayName: '[STG] Validation victim' })
})

after(async () => t?.db.close())

test('report submission is idempotent and the payload hash decides replay or conflict', async () => {
  const first = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-key-0001', p_report: draft(), p_simulation_run_id: null })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.replayed, false)
  assert.equal(first.dataset, 'live')
  assert.match(first.requestHash, /^[0-9a-f]{12}$/)

  const again = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-key-0001', p_report: draft(), p_simulation_run_id: null })
  assert.equal(again.replayed, true)
  assert.equal(again.reportId, first.reportId, 'a retry returns the original report')
  assert.equal(again.requestHash, first.requestHash)

  // Same key, key order changed: the canonical jsonb text is identical, so it is a replay.
  const reordered = Object.fromEntries(Object.entries(draft()).reverse())
  const sameCanonical = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-key-0001', p_report: reordered, p_simulation_run_id: null })
  assert.equal(sameCanonical.replayed, true)

  const changed = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-key-0001', p_report: draft({ urgency: 'critical' }), p_simulation_run_id: null })
  assert.equal(changed.ok, false)
  assert.equal(changed.code, 'idempotency_key_reused')
  assert.equal(changed.details.storedHash, first.requestHash)
  assert.notEqual(changed.details.requestHash, first.requestHash)

  const [{ n }] = await t.query(`select count(*)::int as n from public.sanket_reports where owner_id = $1`, [victim])
  assert.equal(n, 1, 'exactly one report was stored')
  const [receipt] = await t.query(`select request_hash from public.ops_mutation_receipts where idempotency_key = 'submit-key-0001'`)
  assert.equal(receipt.request_hash.slice(0, 12), first.requestHash)
})

test('submission refusals are recorded and replayed deterministically', async () => {
  const helperTry = await ok(helper, 'ops_submit_report', { p_idempotency_key: 'submit-helper-01', p_report: draft(), p_simulation_run_id: null })
  assert.equal(helperTry.code, 'forbidden')

  const invalid = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-invalid-1', p_report: draft({ reporter: { name: '', phone: '', contactPreference: 'phone' } }), p_simulation_run_id: null })
  assert.equal(invalid.code, 'invalid_report')
  const invalidAgain = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-invalid-1', p_report: draft({ reporter: { name: '', phone: '', contactPreference: 'phone' } }), p_simulation_run_id: null })
  assert.equal(invalidAgain.code, 'invalid_report')
  assert.equal(invalidAgain.replayed, true)

  const reserved = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-reserv-1', p_report: draft({ summary: '[STAGING TEST] hidden?' }), p_simulation_run_id: null })
  assert.equal(reserved.code, 'reserved_label', 'a citizen cannot hide a report from live screens')
  const stg = await ok(stgVictim, 'ops_submit_report', { p_idempotency_key: 'submit-stg-0001', p_report: draft({ summary: '[STAGING TEST] companion fixture' }), p_simulation_run_id: null })
  assert.equal(stg.ok, true)
  assert.equal(stg.dataset, 'test_fixture', 'staging validation accounts still create fixtures')

  const fakeRun = await ok(admin, 'ops_submit_report', { p_idempotency_key: 'submit-simrun-1', p_report: draft(), p_simulation_run_id: '00000000-0000-0000-0000-000000000000' })
  assert.equal(fakeRun.code, 'simulation_not_running')
  const victimSim = await ok(victim, 'ops_submit_report', { p_idempotency_key: 'submit-simrun-2', p_report: draft(), p_simulation_run_id: '00000000-0000-0000-0000-000000000000' })
  assert.equal(victimSim.code, 'forbidden')
})

test('a citizen sees a count of nearby live reports and the latest district reading, nothing else', async () => {
  await t.createReport(neighbour, { summary: 'Road under water near the bus stand', location: { ...KUNDAPURA, latitude: 13.628, longitude: 74.6905 } })
  await t.createReport(neighbour, { summary: 'Far away in Karkala', location: { label: 'Karkala', locality: 'Karkala', taluk: 'Karkala', district: 'Udupi', latitude: 13.2146, longitude: 74.9925 } })
  await t.createReport(stgVictim, { summary: '[STAGING TEST] nearby fixture', location: KUNDAPURA })
  await t.rpc(null, 'niriksha_record_observation', {
    p_source: 'test-gauge', p_district: 'Udupi', p_latitude: 13.62, p_longitude: 74.69,
    p_observed_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    p_metrics: { precipitation_mm: 22, precipitation_24h_mm: 180, wind_speed_kmh: 30, river_level_m: 7.2, river_danger_level_m: 7 },
    p_simulation_run_id: null,
  }, 'service_role')

  const ctx = await ok(victim, 'companion_area_context', {
    p_latitude: KUNDAPURA.latitude, p_longitude: KUNDAPURA.longitude, p_locality: 'Kundapura', p_district: 'Udupi',
    p_radius_km: 2, p_window_hours: 24,
  })
  assert.equal(ctx.basis, 'distance')
  // The neighbour's nearby report and the staging validation report made earlier by
  // stgVictim through ops_submit_report are fixtures or far; only the neighbour counts.
  assert.equal(ctx.sameAreaReports, 1, 'own reports, fixtures and distant reports are excluded')
  assert.equal(ctx.weather.riverLevelM, 7.2)
  assert.equal(ctx.weather.riverDangerLevelM, 7)
  assert.ok(ctx.weather.ageMinutes >= 9)
  assert.equal(JSON.stringify(ctx).includes('Road under water'), false, 'no other citizen\'s text is returned')

  const byLocality = await ok(victim, 'companion_area_context', {
    p_latitude: null, p_longitude: null, p_locality: 'kundapura', p_district: 'udupi', p_radius_km: 2, p_window_hours: 24,
  })
  assert.equal(byLocality.basis, 'locality')
  assert.ok(byLocality.sameAreaReports >= 1)

  const anon = await t.rpc(null, 'companion_area_context', { p_latitude: null, p_longitude: null, p_locality: 'x', p_district: 'y', p_radius_km: 2, p_window_hours: 24 })
  assert.ok(anon.error, 'an anonymous caller is refused')
})

test('helpers report field status under leases; the citizen sees progress without helper details', async () => {
  const { report, unit, orderId } = await dispatchedIncident()

  const notMine = await field(otherHelper, 'field-notmine-1', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'en_route' })
  assert.equal(notMine.code, 'not_assigned')

  const stale = await field(helper, 'field-stale-001', { p_incident_id: report, p_expected_order_id: 'DSP-WRONG', p_status: 'en_route' })
  assert.equal(stale.code, 'stale_order')
  assert.equal(stale.details.activeOrderId, orderId)

  const enRoute = await field(helper, 'field-enroute-1', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'en_route', p_note: 'Leaving the base' })
  assert.equal(enRoute.ok, true, JSON.stringify(enRoute))
  assert.equal(enRoute.order.status, 'en_route')
  const replay = await field(helper, 'field-enroute-1', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'en_route', p_note: 'Leaving the base' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.fieldReportId, enRoute.fieldReportId, 'a retry does not write a second field report')

  const blockedNoNote = await field(helper, 'field-blocked-0', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'blocked' })
  assert.equal(blockedNoNote.code, 'invalid_input')
  const blocked = await field(helper, 'field-blocked-1', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'blocked', p_note: 'Bridge at Hangalur submerged' })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.order.status, 'en_route', 'blocked keeps the stage and adds a field log')
  assert.match(blocked.order.field_logs.at(-1).text, /^BLOCKED: Bridge/)

  const mine = await ok(victim, 'companion_my_reports', {})
  const tracked = mine.find((r) => r.id === report)
  assert.equal(tracked.response.stage, 'en_route')
  assert.equal(tracked.response.field.status, 'blocked')
  assert.equal(tracked.response.field.note, undefined, 'helper notes stay with responders')
  assert.equal(tracked.response.field.by, undefined, 'helper names stay with responders')
  assert.equal(mine.some((r) => r.summary === 'Road under water near the bus stand'), false, 'only the citizen\'s own reports')

  const assignments = await ok(helper, 'companion_my_assignments', { p_dataset_mode: 'live_demo' })
  const assigned = assignments.find((a) => a.reportId === report)
  assert.equal(assigned.order.id, orderId)
  assert.equal(assigned.unit.id, unit)
  assert.equal(assigned.field.status, 'blocked')
  assert.equal((await ok(otherHelper, 'companion_my_assignments', { p_dataset_mode: 'live_demo' })).length, 0)
})

test('supplies use a version lease, and rescued releases the unit for the unit counts', async () => {
  const { report, unit, orderId } = await dispatchedIncident({ summary: 'Shelter needs supplies' })
  const before = await ok(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })

  const first = await field(helper, 'supplies-0001', {
    p_incident_id: report, p_expected_order_id: orderId, p_status: null,
    p_supplies: { life_jackets: 12, drinking_water_litres: 200 }, p_expected_supplies_version: 0,
  })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.status, 'supplies')
  assert.deepEqual(first.supplies, { items: { life_jackets: 12, drinking_water_litres: 200 }, version: 1 })

  const lost = await field(helper, 'supplies-0002', {
    p_incident_id: report, p_expected_order_id: orderId, p_status: null,
    p_supplies: { life_jackets: 3 }, p_expected_supplies_version: 0,
  })
  assert.equal(lost.code, 'stale_supplies')
  assert.equal(lost.details.currentVersion, 1)

  const bad = await field(helper, 'supplies-0003', {
    p_incident_id: report, p_expected_order_id: orderId, p_status: null,
    p_supplies: { rocket_fuel: 1 }, p_expected_supplies_version: 1,
  })
  assert.equal(bad.code, 'invalid_input')

  const rescued = await field(helper, 'rescued-0001', {
    p_incident_id: report, p_expected_order_id: orderId, p_status: 'rescued', p_rescued_count: 4,
    p_supplies: { life_jackets: 8 }, p_expected_supplies_version: 1,
  })
  assert.equal(rescued.ok, true, JSON.stringify(rescued))
  assert.equal(rescued.order.status, 'resolved')
  assert.equal(rescued.unitStatus, 'available')
  assert.equal(rescued.supplies.version, 2)

  const after = await ok(helper, 'ops_situation_summary', { p_mode: 'live_demo', p_replay_run_id: null })
  assert.equal(after.units.available, before.units.available + 1, 'the released unit is counted as available')
  assert.equal(after.units.deployed, before.units.deployed - 1)
  assert.equal(after.invariant.ok, true)

  const closed = await field(helper, 'after-resolve-1', { p_incident_id: report, p_expected_order_id: orderId, p_status: 'on_scene' })
  assert.equal(closed.code, 'no_active_dispatch')

  const [{ version, items }] = await t.query('select version, items from public.sena_unit_supplies where unit_id = $1', [unit])
  assert.equal(version, 2)
  assert.deepEqual(items, { life_jackets: 8, drinking_water_litres: 200 })

  const activity = await ok(helper, 'ops_field_activity', { p_limit: 50 })
  assert.ok(activity.reports.some((r) => r.order_id === orderId && r.status === 'rescued' && r.rescued_count === 4))
  assert.ok(activity.reports.every((r) => !('idempotency_key' in r)))
  assert.ok(activity.supplies.some((s) => s.unitId === unit && s.version === 2))
  assert.ok((await t.rpc(victim, 'ops_field_activity', { p_limit: 5 })).error, 'citizens cannot read field activity')
})

test('an update refused under the locks writes neither supplies nor a field report', async () => {
  const { report, unit, orderId } = await dispatchedIncident({ summary: 'Refusal check' })
  // The order is resolved by another path first; the update's supplies would otherwise be written.
  await ok(helper, 'sena_resolve_dispatch', { p_incident_id: report, p_note: 'Done', p_outcome: { rescuedCount: 1 }, p_expected_order_id: orderId })
  const r = await field(helper, 'rollback-0001', {
    p_incident_id: report, p_expected_order_id: orderId, p_status: 'on_scene',
    p_supplies: { food_packets: 5 }, p_expected_supplies_version: 0,
  })
  assert.equal(r.code, 'no_active_dispatch')
  const rows = await t.query(`select count(*)::int as n from public.ops_field_reports where order_id = $1`, [orderId])
  assert.equal(rows[0].n, 0)
  assert.equal((await t.query('select count(*)::int as n from public.sena_unit_supplies where unit_id = $1', [unit]))[0].n, 0)
})

test('field updates and assignments respect the dataset mode', async () => {
  const fixture = await t.createReport(stgVictim, { summary: '[STAGING TEST] field fixture', location: KUNDAPURA })
  await t.moveReportToReview(helper, fixture)
  await t.verifyReport(helper, fixture)
  await ok(helper, 'assign_sanket_report', { p_report_id: fixture, p_helper_id: helper, p_note: null })
  const unit = await t.createUnit({ id: 'UNIT-STGTEST-FIELD', name: '[STAGING TEST] Field unit' })
  const d = await ok(helper, 'ops_dispatch', { p_idempotency_key: 'dispatch-fixture-1', p_incident_id: fixture, p_unit_id: unit, p_priority: 'high', p_mission_brief: 'QA', p_dataset_mode: 'qa' })
  assert.equal(d.ok, true, JSON.stringify(d))

  const live = await field(helper, 'fixture-field-1', { p_incident_id: fixture, p_expected_order_id: d.order.id, p_status: 'en_route' })
  assert.equal(live.code, 'dataset_mismatch')
  const qa = await field(helper, 'fixture-field-2', { p_incident_id: fixture, p_expected_order_id: d.order.id, p_status: 'en_route', p_dataset_mode: 'qa' })
  assert.equal(qa.ok, true)

  const liveList = await ok(helper, 'companion_my_assignments', { p_dataset_mode: 'live_demo' })
  assert.equal(liveList.some((a) => a.reportId === fixture), false, 'fixtures are not listed on live screens')
  const qaList = await ok(helper, 'companion_my_assignments', { p_dataset_mode: 'qa' })
  assert.equal(qaList.some((a) => a.reportId === fixture), true)
})

test('NIRIKSHA never links a staging fixture into a live incident', async () => {
  const liveReport = await t.createReport(neighbour, { summary: 'Temple hall flooded, people on the stage', location: KUNDAPURA })
  await runWorker()
  const [{ incident_id: liveIncident }] = await t.query(
    'select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [liveReport])

  const fixture = await t.createReport(stgVictim, { summary: '[STAGING TEST] Temple hall flooded, people on the stage', location: KUNDAPURA })
  const [{ m }] = await t.query('select public.niriksha_match_report($1) as m', [fixture])
  assert.equal(m.dataset, 'test_fixture')
  assert.equal(m.candidates.some((c) => c.incidentId === liveIncident), false)

  const twin = await t.createReport(victim, { summary: 'Temple hall flooded, people on the stage', location: KUNDAPURA })
  const [{ m: liveMatch }] = await t.query('select public.niriksha_match_report($1) as m', [twin])
  assert.ok(liveMatch.candidates.some((c) => c.incidentId === liveIncident), 'live near-duplicates still match')

  await runWorker()
  const [{ incident_id: fixtureIncident }] = await t.query(
    'select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null', [fixture])
  assert.notEqual(fixtureIncident, liveIncident)
})

test('health: responders get the full verdict, citizens only the effective mode', async () => {
  await t.query(`update public.agent_registry set last_heartbeat_at = now() - interval '5 hours'`)
  const full = await ok(helper, 'ops_system_health', {})
  assert.equal(full.effectiveMode, 'manual')
  assert.ok(Array.isArray(full.agents))

  const citizen = await ok(victim, 'companion_service_status', {})
  assert.equal(citizen.effectiveMode, 'manual')
  assert.equal(citizen.automationLive, false)
  assert.equal('agents' in citizen, false, 'no worker details for citizens')
  assert.match(citizen.message, /still recorded/)
  assert.ok((await t.rpc(victim, 'ops_system_health', {})).error)

  await t.query(`update public.agent_registry set last_heartbeat_at = now()`)
  assert.equal((await ok(victim, 'companion_service_status', {})).automationLive, true)
})

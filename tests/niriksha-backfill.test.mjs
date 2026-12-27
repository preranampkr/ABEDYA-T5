// The Phase 2 backfill, run against data created before the migration: one
// incident per citizen report, every dispatch order (including reassigned ones)
// traceable to an incident at its own priority, no existing row changed, no
// events emitted, and a TATPAR task queued before the migration still assessed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

const PHASE_2 = '20261220000500'

// Existing tables whose rows the migration must not change. New columns added to
// sandesh_messages are excluded from its comparison.
const UNCHANGED = {
  sanket_reports: 'id',
  sena_dispatch_orders: 'id',
  sena_response_units: 'id',
  medha_incident_analysis: 'report_id',
  medha_priority_overrides: 'id',
  agent_events: 'id',
  agent_tasks: 'id',
  agent_actions: 'id',
  sandesh_messages: 'id',
}

async function snapshot(t) {
  const out = {}
  for (const [table, key] of Object.entries(UNCHANGED)) {
    const rows = await t.query(
      // Columns added by later migrations (empty on existing rows) are not part of the comparison.
      `select (to_jsonb(x) - 'incident_id' - 'source_event_id' - 'logical_key'
                 - 'cancelled_at' - 'cancelled_by' - 'cancelled_by_label' - 'cancellation_reason'
                 - 'location_accuracy_m')::text as row
       from public.${table} x order by ${key}`)
    out[table] = rows.map((r) => r.row)
  }
  // sena_dispatch_orders.incident_id is an existing column (the report id): stripped above, compared here.
  out.order_reports = (await t.query('select id, incident_id from public.sena_dispatch_orders order by id')).map((r) => `${r.id}:${r.incident_id}`)
  return out
}

test('the backfill consolidates existing data without changing it', async () => {
  const t = await createTestDb({ stopBefore: PHASE_2 })
  const victim = await t.createUser()
  const helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  const n = niriksha(t)

  // Before Phase 2: a dispatched-then-reassigned report, a dispatched report at another
  // priority, an assessed report, a fresh report whose TATPAR task is still queued, and a
  // simulated report.
  const reassigned = await t.createReport(victim)
  await t.verifyReport(helper, reassigned)
  const [u1, u2, u3] = [await t.createUnit(), await t.createUnit(), await t.createUnit()]
  const first = await t.rpc(helper, 'sena_commit_assignment', { p_incident_id: reassigned, p_unit_id: u1, p_priority: 'critical', p_mission_brief: 'Boats to the street' })
  assert.equal(first.data.ok, true, JSON.stringify(first))
  const moved = await t.rpc(helper, 'sena_reassign_unit', { p_incident_id: reassigned, p_expected_order_id: first.data.order.id, p_new_unit_id: u2, p_reason: 'Boat engine failure on the original unit' })
  assert.equal(moved.data.ok, true, JSON.stringify(moved))

  const lowOrder = await t.createReport(victim, { summary: 'Shop flooded near the market' })
  await t.verifyReport(helper, lowOrder)
  const second = await t.rpc(helper, 'sena_commit_assignment', { p_incident_id: lowOrder, p_unit_id: u3, p_priority: 'low', p_mission_brief: 'Check the shop' })
  assert.equal(second.data.ok, true, JSON.stringify(second))

  const assessed = await t.createReport(victim, { summary: 'Road blocked by fallen tree', category: 'blocked_road' })
  await t.query('select public.medha_assess_core($1)', [assessed])

  const queued = await t.createReport(victim, { summary: 'Elderly couple stranded upstairs' })
  const run = await n.run()
  const simulated = (await n.service('sim_create_incident', { p_run_id: run, p_owner_id: victim, p_report: {
    reportType: 'sos', category: 'flooding', urgency: 'high', summary: 'Simulated report', assistanceNeeds: ['rescue'],
    location: { label: 'x', locality: 'Brahmavar', taluk: 'Brahmavar', district: 'Udupi', latitude: 13.43, longitude: 74.74 } } })).data

  const userReports = (await t.query(`select id from public.sanket_reports where origin_kind = 'user_submission' order by created_at, id`)).map((r) => r.id)
  const demoReports = (await t.query(`select count(*)::int as n from public.sanket_reports where origin_kind <> 'user_submission'`))[0].n
  const orders = await t.query('select id, incident_id, priority, status from public.sena_dispatch_orders order by id')
  assert.equal(orders.length, 3, 'reassignment created a second order for the same report')
  const queuedTask = await t.query(`select t.status from public.agent_tasks t join public.agent_events e on e.id = t.event_id
                                    where e.event_type = 'incident.reported' and e.aggregate_id = $1 and t.agent = 'TATPAR'`, [queued])
  assert.deepEqual(queuedTask.map((r) => r.status), ['pending'], 'a TATPAR task is waiting when the migration runs')

  const before = await snapshot(t)
  const [{ n: eventsBefore }] = await t.query('select coalesce(max(id), 0)::int as n from public.agent_events')
  await t.applyRemaining()
  assert.deepEqual(await snapshot(t), before, 'no existing row changed')
  // The one new column on an existing table is left out above; on existing rows it must stay empty.
  assert.equal((await t.query('select count(*)::int as n from public.sanket_reports where location_accuracy_m is not null'))[0].n, 0,
    'location accuracy is unknown (null) on every existing report')
  assert.equal((await t.query('select coalesce(max(id), 0)::int as n from public.agent_events'))[0].n, eventsBefore, 'no events emitted')

  // One incident per citizen report, each its own primary, in creation order.
  const memberships = await t.query(
    `select m.report_id, m.incident_id, m.role, m.cause, m.linked_by_kind, i.primary_membership_id = m.id as is_primary,
            i.simulation_run_id, i.created_by_kind, i.priority_snapshot
     from public.niriksha_incident_reports m join public.niriksha_incidents i on i.id = m.incident_id
     order by m.incident_id`)
  assert.deepEqual(memberships.map((m) => m.report_id), userReports)
  assert.ok(memberships.every((m) => m.role === 'primary' && m.cause === 'backfill' && m.linked_by_kind === 'backfill' && m.is_primary && m.created_by_kind === 'backfill'))
  assert.equal(new Set(memberships.map((m) => m.incident_id)).size, userReports.length)
  assert.equal(memberships.find((m) => m.report_id === simulated).simulation_run_id, run)
  assert.equal(memberships.find((m) => m.report_id === queued).simulation_run_id, null)
  assert.ok(memberships.every((m) => userReports.includes(m.report_id)), `demo reports without orders (${demoReports}) get no incident`)

  // Every order, reassigned ones included, links to its report's incident at its own priority.
  const links = await t.query('select order_id, incident_id, order_priority from public.niriksha_dispatch_links order by order_id')
  assert.deepEqual(links.map((l) => [l.order_id, l.incident_id, l.order_priority]),
    orders.map((o) => [o.id, memberships.find((m) => m.report_id === o.incident_id).incident_id, o.priority]))
  assert.equal(links.filter((l) => l.incident_id === memberships.find((m) => m.report_id === reassigned).incident_id).length, 2)

  // The priority snapshot is the computed priority, and nothing is left queued for comparison.
  for (const m of memberships) {
    const [{ p }] = await t.query(`select public.niriksha_incident_summary($1) ->> 'priority' as p`, [m.incident_id])
    assert.equal(m.priority_snapshot, p, m.incident_id)
  }
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_priority_dirty'))[0].n, 0)

  // A new order on a backfilled report is linked to that report's incident.
  await t.verifyReport(helper, assessed)
  const u4 = await t.createUnit()
  const third = await t.rpc(helper, 'sena_commit_assignment', { p_incident_id: assessed, p_unit_id: u4, p_priority: 'medium', p_mission_brief: 'Clear the road' })
  assert.equal(third.data.ok, true, JSON.stringify(third))
  const [link] = await t.query('select incident_id, order_priority from public.niriksha_dispatch_links where order_id = $1', [third.data.order.id])
  assert.deepEqual(link, { incident_id: memberships.find((m) => m.report_id === assessed).incident_id, order_priority: 'medium' })

  // The TATPAR task queued before the migration still assesses its report.
  const db = { rpc: async (name, args) => {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  } }
  await runUntilIdle({ db, composer: templateComposer, worker: 'w', agents: ['TATPAR'] })
  const assessment = await t.query(`select status from public.agent_actions where action_type = 'tatpar.assess_incident' and target_id = $1`, [queued])
  assert.deepEqual(assessment.map((a) => a.status), ['executed'])
  assert.equal((await t.query('select count(*)::int as n from public.medha_incident_analysis where report_id = $1', [queued]))[0].n, 1)

  await t.db.close()
})

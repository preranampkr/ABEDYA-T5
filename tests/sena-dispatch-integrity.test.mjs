import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'

// Every test runs the real migrations in an in-process PostgreSQL (PGlite) and calls the
// RPCs as the `authenticated` role with a JWT subject, the way PostgREST does.

let t
let victim
let helper
let admin

before(async () => {
  t = await createTestDb()
  victim = await t.createUser({ displayName: 'Citizen' })
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  admin = await t.createUser({ role: 'admin', displayName: 'Admin Ravi' })

  // Test-only hooks used to simulate a concurrent claim and a mid-transaction failure.
  await t.db.exec(`
    create table public.test_race (incident_id text not null);
    create table public.test_fail_audit (incident_id text not null);

    create function public.test_simulate_competing_claim() returns trigger language plpgsql as $$
    begin
      if new.mission_brief = 'SIMULATE_RACE' then
        insert into public.sena_dispatch_orders
          (id, incident_id, unit_id, unit_name, status, priority, mission_brief, assigned_by)
        select 'DSP-RACE-WINNER', incident_id, new.unit_id, new.unit_name, 'dispatched', 'high',
          'competing claim', 'Other operator'
        from public.test_race limit 1;
      end if;
      return new;
    end $$;
    create trigger test_simulate_competing_claim before insert on public.sena_dispatch_orders
      for each row execute function public.test_simulate_competing_claim();

    create function public.test_fail_audit_insert() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from public.test_fail_audit f where f.incident_id = new.changed_fields ->> 'incident_id') then
        raise exception 'Simulated audit failure';
      end if;
      return new;
    end $$;
    create trigger test_fail_audit_insert before insert on public.audit_records
      for each row execute function public.test_fail_audit_insert();
  `)
})

after(async () => {
  await t?.db.close()
})

async function verifiedIncident() {
  const id = await t.createReport(victim)
  await t.verifyReport(helper, id)
  return id
}

function commit(userId, incidentId, unitId, extra = {}) {
  return t.rpc(userId, 'sena_commit_assignment', {
    p_incident_id: incidentId,
    p_unit_id: unitId,
    p_priority: 'critical',
    p_mission_brief: 'Deploy boats to the flooded street',
    ...extra,
  })
}

function reassign(userId, incidentId, expectedOrderId, newUnitId, reason = 'Boat engine failure on the original unit') {
  return t.rpc(userId, 'sena_reassign_unit', {
    p_incident_id: incidentId,
    p_expected_order_id: expectedOrderId,
    p_new_unit_id: newUnitId,
    p_reason: reason,
  })
}

async function unit(id) {
  return (await t.query('select status, assigned_incident_id from public.sena_response_units where id = $1', [id]))[0]
}

async function ordersFor(incidentId) {
  return t.query(
    'select id, unit_id, status, superseded_by, released_at, reassignment_reason from public.sena_dispatch_orders where incident_id = $1 order by dispatched_at, id',
    [incidentId],
  )
}

test('successful assignment creates the order, deploys the unit and writes an audit record', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()

  const { data, error } = await commit(helper, incident, unitId)
  assert.equal(error, null)
  assert.equal(data.ok, true)
  assert.equal(data.order.status, 'dispatched')
  assert.equal(data.order.unit_id, unitId)
  assert.equal(data.order.assigned_by, 'Helper Asha', 'dispatcher name comes from the profile, not the client')
  assert.match(data.order.id, /^DSP-[0-9A-F]{12}$/)
  assert.equal(data.previousIncidentStatus, 'submitted')
  assert.equal(data.incidentStatus, 'in_progress', 'the SANKET report moves with the dispatch')

  assert.deepEqual(await unit(unitId), { status: 'deployed', assigned_incident_id: incident })
  const audit = await t.query(
    `select actor_id, changed_fields from public.audit_records where action = 'sena_unit_dispatched' and entity_id = $1`,
    [data.order.id],
  )
  assert.equal(audit.length, 1)
  assert.equal(audit[0].actor_id, helper)
  assert.equal(audit[0].changed_fields.unit_id, unitId)
  assert.deepEqual(audit[0].changed_fields.report_status, { from: 'submitted', to: 'in_progress', steps: 4 })

  // Rows written in one transaction share a timestamp, so compare as a set.
  const history = await t.query(
    'select from_status, to_status, actor_id from public.sanket_report_status_history where report_id = $1',
    [incident],
  )
  const steps = history.filter((h) => h.from_status !== null)
  assert.deepEqual(steps.map((h) => `${h.from_status}>${h.to_status}`).sort(), [
    'assigned>in_progress', 'incoming>under_review', 'submitted>incoming', 'under_review>assigned',
  ])
  assert.ok(steps.every((h) => h.actor_id === helper))
  const assignments = await t.query(
    'select helper_id from public.sanket_report_assignments where report_id = $1 and ended_at is null',
    [incident],
  )
  assert.deepEqual(assignments, [{ helper_id: helper }], 'the dispatcher becomes the report assignee')
})

test('admins can dispatch too', async () => {
  const incident = await verifiedIncident()
  const { data } = await commit(admin, incident, await t.createUnit())
  assert.equal(data.ok, true)
})

test('a unit that is already deployed or resting cannot be assigned', async () => {
  const first = await verifiedIncident()
  const second = await verifiedIncident()
  const unitId = await t.createUnit()
  assert.equal((await commit(helper, first, unitId)).data.ok, true)

  const { data } = await commit(helper, second, unitId)
  assert.equal(data.ok, false)
  assert.equal(data.code, 'unit_unavailable')
  assert.equal(data.details.assignedIncidentId, first)
  assert.deepEqual(await ordersFor(second), [])

  const resting = await t.createUnit({ status: 'rest' })
  const rest = await commit(helper, second, resting)
  assert.equal(rest.data.code, 'unit_unavailable')
  assert.equal((await unit(resting)).status, 'rest')
})

test('invalid incidents are rejected: unknown, unverified, resolved, and bad input', async () => {
  const unitId = await t.createUnit()

  assert.equal((await commit(helper, 'SNK-9999', unitId)).data.code, 'incident_not_found')

  const unverified = await t.createReport(victim)
  const notEligible = await commit(helper, unverified, unitId)
  assert.equal(notEligible.data.code, 'incident_not_eligible')
  assert.equal(notEligible.data.details.verificationStatus, 'unverified')

  const incident = await verifiedIncident()
  assert.equal((await commit(helper, incident, 'UNIT-NOPE')).data.code, 'unit_not_found')
  assert.equal((await commit(helper, incident, unitId, { p_priority: 'urgent' })).data.code, 'invalid_input')
  assert.equal((await commit(helper, incident, unitId, { p_mission_brief: '   ' })).data.code, 'invalid_input')

  const resolved = await verifiedIncident()
  await t.moveReportToReview(helper, resolved)
  for (const [fn, args] of [
    ['assign_sanket_report', { p_report_id: resolved }],
    ['transition_sanket_report', { p_report_id: resolved, p_to_status: 'in_progress' }],
    ['transition_sanket_report', { p_report_id: resolved, p_to_status: 'resolved' }],
  ]) {
    assert.equal((await t.rpc(helper, fn, args)).error, null)
  }
  const closedOut = await commit(helper, resolved, unitId)
  assert.equal(closedOut.data.code, 'incident_not_eligible')
  assert.equal(closedOut.data.details.status, 'resolved')

  assert.deepEqual(await unit(unitId), { status: 'available', assigned_incident_id: null })
})

test('callers without an active helper or admin role cannot dispatch, and clients cannot insert orders directly', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const pendingHelper = await t.createUser({ role: 'helper', status: 'pending' })
  const suspendedAdmin = await t.createUser({ role: 'admin', status: 'suspended' })

  assert.equal((await commit(victim, incident, unitId)).data.code, 'forbidden')
  assert.equal((await commit(pendingHelper, incident, unitId)).data.code, 'forbidden')
  assert.equal((await commit(suspendedAdmin, incident, unitId)).data.code, 'forbidden')
  assert.equal((await commit(null, incident, unitId)).data.code, 'not_authenticated')

  const anon = await t.rpc(null, 'sena_commit_assignment', {
    p_incident_id: incident, p_unit_id: unitId, p_priority: 'high', p_mission_brief: 'x',
  }, 'anon')
  assert.equal(anon.error?.code, '42501')

  await assert.rejects(
    t.asRole('authenticated', helper, (tx) =>
      tx.query(
        `insert into public.sena_dispatch_orders (id, incident_id, unit_id, unit_name, priority, mission_brief, assigned_by)
         values ('DSP-DIRECT', $1, $2, 'x', 'high', 'direct insert', 'Helper')`,
        [incident, unitId],
      ),
    ),
    /permission denied/,
  )
  assert.deepEqual(await ordersFor(incident), [])
  assert.deepEqual(await unit(unitId), { status: 'available', assigned_incident_id: null })
})

test('an incident with an active order cannot be dispatched again (duplicate assignment)', async () => {
  const incident = await verifiedIncident()
  const firstUnit = await t.createUnit()
  const secondUnit = await t.createUnit()
  const first = await commit(helper, incident, firstUnit)

  const { data } = await commit(helper, incident, secondUnit)
  assert.equal(data.code, 'incident_already_dispatched')
  assert.equal(data.details.orderId, first.data.order.id)
  assert.equal((await unit(secondUnit)).status, 'available')
  assert.equal((await ordersFor(incident)).length, 1)
})

test('a concurrent claim that lands between the checks and the insert loses cleanly', async () => {
  // Simulates another transaction committing a claim on the same unit after this call's
  // availability checks: the unique index rejects the insert and the handler rolls back.
  const incident = await verifiedIncident()
  const competitor = await verifiedIncident()
  const unitId = await t.createUnit()
  await t.query('insert into public.test_race (incident_id) values ($1)', [competitor])
  try {
    const { data, error } = await commit(helper, incident, unitId, { p_mission_brief: 'SIMULATE_RACE' })
    assert.equal(error, null)
    assert.equal(data.ok, false)
    assert.equal(data.code, 'unit_unavailable')
  } finally {
    await t.query('delete from public.test_race')
  }
  assert.deepEqual(await ordersFor(incident), [])
  assert.deepEqual(await ordersFor(competitor), [], 'the simulated competing row was rolled back with the block')
  assert.deepEqual(await unit(unitId), { status: 'available', assigned_incident_id: null })
})

test('the database itself refuses a second active order for one unit', async () => {
  const a = await verifiedIncident()
  const b = await verifiedIncident()
  const unitId = await t.createUnit()
  await commit(helper, a, unitId)
  await assert.rejects(
    t.query(
      `insert into public.sena_dispatch_orders (id, incident_id, unit_id, unit_name, priority, mission_brief, assigned_by)
       values ('DSP-SECOND', $1, $2, 'x', 'high', 'second claim', 'Service')`,
      [b, unitId],
    ),
    /sena_dispatch_one_active_order_per_unit/,
  )
})

test('a failure after the first write rolls back the whole assignment', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  await t.query('insert into public.test_fail_audit (incident_id) values ($1)', [incident])
  try {
    const { data, error } = await commit(helper, incident, unitId)
    assert.equal(data, null)
    assert.match(error.message, /Simulated audit failure/)
  } finally {
    await t.query('delete from public.test_fail_audit')
  }
  assert.deepEqual(await ordersFor(incident), [], 'order insert rolled back')
  assert.deepEqual(await unit(unitId), { status: 'available', assigned_incident_id: null }, 'unit update rolled back')
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'submitted', 'report status rolled back')
  const assignments = await t.query('select 1 from public.sanket_report_assignments where report_id = $1', [incident])
  assert.equal(assignments.length, 0, 'report assignment rolled back')
})

test('an approved reassignment releases the old unit, reserves the new one and keeps history', async () => {
  const incident = await verifiedIncident()
  const oldUnit = await t.createUnit()
  const newUnit = await t.createUnit()
  const first = await commit(helper, incident, oldUnit)

  const { data, error } = await reassign(helper, incident, first.data.order.id, newUnit)
  assert.equal(error, null)
  assert.equal(data.ok, true)
  assert.equal(data.order.unit_id, newUnit)
  assert.equal(data.order.status, 'dispatched')
  assert.equal(data.order.priority, 'critical', 'priority carries over')
  assert.equal(data.previousOrder.status, 'reassigned')
  assert.equal(data.previousOrder.superseded_by, data.order.id)

  const history = await ordersFor(incident)
  assert.equal(history.length, 2)
  const old = history.find((row) => row.id === first.data.order.id)
  assert.equal(old.status, 'reassigned')
  assert.ok(old.released_at)
  assert.equal(old.reassignment_reason, 'Boat engine failure on the original unit')

  assert.deepEqual(await unit(oldUnit), { status: 'available', assigned_incident_id: null })
  assert.deepEqual(await unit(newUnit), { status: 'deployed', assigned_incident_id: incident })

  const audit = await t.query(
    `select changed_fields from public.audit_records where action = 'sena_unit_reassigned' and entity_id = $1`,
    [data.order.id],
  )
  assert.equal(audit.length, 1)
  assert.equal(audit[0].changed_fields.from_unit_id, oldUnit)
  assert.equal(audit[0].changed_fields.reason, 'Boat engine failure on the original unit')

  // The released unit can serve another incident.
  const other = await verifiedIncident()
  assert.equal((await commit(helper, other, oldUnit)).data.ok, true)
})

test('reassignment fails safely without approval, with a stale order, or onto a busy unit', async () => {
  const incident = await verifiedIncident()
  const oldUnit = await t.createUnit()
  const busyUnit = await t.createUnit()
  const freeUnit = await t.createUnit()
  const { data: first } = await commit(helper, incident, oldUnit)
  await commit(helper, await verifiedIncident(), busyUnit)

  assert.equal((await reassign(helper, incident, first.order.id, freeUnit, 'too short')).data.code, 'approval_required')
  const stale = await reassign(helper, incident, 'DSP-OLDVERSION', freeUnit)
  assert.equal(stale.data.code, 'stale_order')
  assert.equal(stale.data.details.activeOrderId, first.order.id)
  assert.equal((await reassign(helper, incident, first.order.id, busyUnit)).data.code, 'unit_unavailable')
  assert.equal((await reassign(helper, incident, first.order.id, oldUnit)).data.code, 'invalid_input')
  assert.equal((await reassign(victim, incident, first.order.id, freeUnit)).data.code, 'forbidden')
  assert.equal((await reassign(helper, await verifiedIncident(), 'DSP-NONE', freeUnit)).data.code, 'no_active_dispatch')

  const history = await ordersFor(incident)
  assert.equal(history.length, 1)
  assert.equal(history[0].status, 'dispatched')
  assert.deepEqual(await unit(oldUnit), { status: 'deployed', assigned_incident_id: incident })
  assert.deepEqual(await unit(freeUnit), { status: 'available', assigned_incident_id: null })
})

test('a failure during reassignment rolls back every step', async () => {
  const incident = await verifiedIncident()
  const oldUnit = await t.createUnit()
  const newUnit = await t.createUnit()
  const { data: first } = await commit(helper, incident, oldUnit)

  await t.query('insert into public.test_fail_audit (incident_id) values ($1)', [incident])
  try {
    const { error } = await reassign(helper, incident, first.order.id, newUnit)
    assert.match(error.message, /Simulated audit failure/)
  } finally {
    await t.query('delete from public.test_fail_audit')
  }
  const history = await ordersFor(incident)
  assert.equal(history.length, 1)
  assert.equal(history[0].status, 'dispatched')
  assert.equal(history[0].superseded_by, null)
  assert.deepEqual(await unit(oldUnit), { status: 'deployed', assigned_incident_id: incident })
  assert.deepEqual(await unit(newUnit), { status: 'available', assigned_incident_id: null })
})

test('a reassigned order must name its replacement and a reason', async () => {
  const incident = await verifiedIncident()
  const { data } = await commit(helper, incident, await t.createUnit())
  await assert.rejects(
    t.query(`update public.sena_dispatch_orders set status = 'reassigned', released_at = now() where id = $1`, [data.order.id]),
    /sena_dispatch_orders_reassignment_consistency/,
  )
})

test('dispatch functions lock the incident and unit rows', async () => {
  const [row] = await t.query(
    `select pg_get_functiondef('public.sena_commit_assignment_core(uuid,text,text,text,text,text,text)'::regprocedure) as commit_def,
            pg_get_functiondef('public.sena_reassign_unit(text,text,text,text,text)'::regprocedure) as reassign_def`,
  )
  assert.equal((row.commit_def.match(/for update/gi) ?? []).length, 2)
  assert.match(row.reassign_def, /order by id\s+for update/i)
})

test('dispatch keeps an existing SANKET assignee and skips steps already taken', async () => {
  const incident = await verifiedIncident()
  const otherHelper = await t.createUser({ role: 'helper', displayName: 'Helper Ravi' })
  await t.moveReportToReview(helper, incident)
  const assigned = await t.rpc(otherHelper, 'assign_sanket_report', { p_report_id: incident, p_helper_id: null, p_note: 'Taking this one' })
  assert.equal(assigned.error, null)

  const { data } = await commit(helper, incident, await t.createUnit())
  assert.equal(data.ok, true)
  assert.equal(data.previousIncidentStatus, 'assigned')
  assert.equal(data.incidentStatus, 'in_progress')
  const assignments = await t.query(
    'select helper_id from public.sanket_report_assignments where report_id = $1 and ended_at is null',
    [incident],
  )
  assert.deepEqual(assignments, [{ helper_id: otherHelper }])
})

test('resolving a dispatch resolves the order, releases the unit and resolves the report in one step', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const { data: dispatched } = await commit(helper, incident, unitId)

  const { data, error } = await t.rpc(helper, 'sena_resolve_dispatch', {
    p_incident_id: incident,
    p_note: 'All residents evacuated',
    p_outcome: { rescuedCount: 6, assistedCount: 2 },
    p_expected_order_id: dispatched.order.id,
  })
  assert.equal(error, null)
  assert.equal(data.ok, true)
  assert.equal(data.order.status, 'resolved')
  assert.equal(data.order.outcome.rescuedCount, 6)
  assert.equal(data.order.outcome.notes, 'All residents evacuated')
  assert.equal(data.order.field_logs.at(-1).stage, 'resolved')
  assert.equal(data.previousIncidentStatus, 'in_progress')
  assert.equal(data.incidentStatus, 'resolved')
  assert.deepEqual(await unit(unitId), { status: 'available', assigned_incident_id: null })
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'resolved')
  const audit = await t.query(
    `select 1 from public.audit_records where action = 'sena_dispatch_resolved' and entity_id = $1`,
    [dispatched.order.id],
  )
  assert.equal(audit.length, 1)

  const again = await t.rpc(helper, 'sena_resolve_dispatch', { p_incident_id: incident })
  assert.equal(again.data.code, 'no_active_dispatch')
  // The unit is free for the next incident.
  const next = await commit(helper, await verifiedIncident(), unitId)
  assert.equal(next.data.ok, true)
})

test('resolve refuses stale orders, bad outcomes and callers without access', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  await commit(helper, incident, unitId)

  const stale = await t.rpc(helper, 'sena_resolve_dispatch', { p_incident_id: incident, p_expected_order_id: 'DSP-OLD' })
  assert.equal(stale.data.code, 'stale_order')
  const badCount = await t.rpc(helper, 'sena_resolve_dispatch', { p_incident_id: incident, p_outcome: { rescuedCount: -1 } })
  assert.equal(badCount.data.code, 'invalid_input')
  const victimCall = await t.rpc(victim, 'sena_resolve_dispatch', { p_incident_id: incident })
  assert.equal(victimCall.data.code, 'forbidden')
  const anonCall = await t.rpc(null, 'sena_resolve_dispatch', { p_incident_id: incident }, 'anon')
  assert.ok(anonCall.error, 'anon cannot execute the function')
  const helperOnly = await t.rpc(helper, 'sena_advance_sanket_report', {
    p_report_id: incident, p_target: 'resolved', p_actor: helper, p_actor_label: 'x', p_note: 'x',
  })
  assert.ok(helperOnly.error, 'the internal advance helper is not callable by clients')

  assert.deepEqual(await unit(unitId), { status: 'deployed', assigned_incident_id: incident }, 'nothing changed')
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'in_progress')
})

test('a failure while resolving rolls back the order, unit and report', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const { data: dispatched } = await commit(helper, incident, unitId)
  await t.query('insert into public.test_fail_audit (incident_id) values ($1)', [incident])
  try {
    const { error } = await t.rpc(helper, 'sena_resolve_dispatch', { p_incident_id: incident })
    assert.match(error.message, /Simulated audit failure/)
  } finally {
    await t.query('delete from public.test_fail_audit')
  }
  const [order] = await t.query('select status from public.sena_dispatch_orders where id = $1', [dispatched.order.id])
  assert.equal(order.status, 'dispatched')
  assert.deepEqual(await unit(unitId), { status: 'deployed', assigned_incident_id: incident })
  const [report] = await t.query('select status from public.sanket_reports where id = $1', [incident])
  assert.equal(report.status, 'in_progress')
})

test('helpers can no longer update SENA units or orders directly', async () => {
  const incident = await verifiedIncident()
  const unitId = await t.createUnit()
  const { data } = await commit(helper, incident, unitId)
  for (const sql of [
    [`update public.sena_response_units set status = 'available' where id = $1`, [unitId]],
    [`update public.sena_dispatch_orders set status = 'en_route' where id = $1`, [data.order.id]],
  ]) {
    await assert.rejects(
      t.asRole('authenticated', helper, (tx) => tx.query(sql[0], sql[1])),
      /permission denied/,
    )
  }
  assert.deepEqual(await unit(unitId), { status: 'deployed', assigned_incident_id: incident })
  const policies = await t.query(
    `select policyname from pg_policies where tablename in ('sena_response_units', 'sena_dispatch_orders') order by 1`,
  )
  assert.deepEqual(policies.map((p) => p.policyname), ['sena_dispatches_helper_read', 'sena_units_helper_read'])
})

test('stage changes are locked, audited, validated and refuse stale or closed orders', async () => {
  const incident = await verifiedIncident()
  const { data } = await commit(helper, incident, await t.createUnit())
  const stage = (args) => t.rpc(helper, 'sena_update_dispatch_stage', { p_incident_id: incident, ...args })

  const ok = await stage({ p_stage: 'on_scene', p_note: 'Team on site', p_expected_order_id: data.order.id })
  assert.equal(ok.data.ok, true)
  assert.equal(ok.data.order.status, 'on_scene')
  assert.equal(ok.data.order.field_logs.at(-1).text, 'Team on site')
  const audit = await t.query(`select changed_fields from public.audit_records where action = 'sena_dispatch_stage_changed' and entity_id = $1`, [data.order.id])
  assert.deepEqual(audit[0].changed_fields, { incident_id: incident, from: 'dispatched', to: 'on_scene' })

  assert.equal((await stage({ p_stage: 'resolved' })).data.code, 'invalid_input', 'resolve has its own RPC')
  assert.equal((await stage({ p_stage: 'reassigned' })).data.code, 'invalid_input')
  assert.equal((await stage({ p_stage: 'en_route', p_expected_order_id: 'DSP-OLD' })).data.code, 'stale_order')
  assert.equal((await t.rpc(victim, 'sena_update_dispatch_stage', { p_incident_id: incident, p_stage: 'en_route' })).data.code, 'forbidden')
  assert.equal((await t.rpc(helper, 'sena_update_dispatch_stage', { p_incident_id: await verifiedIncident(), p_stage: 'en_route' })).data.code, 'no_active_dispatch')
})

test('field logs append without losing concurrent entries', async () => {
  const incident = await verifiedIncident()
  const { data } = await commit(helper, incident, await t.createUnit())
  const results = await Promise.all(
    ['first', 'second', 'third'].map((text) => t.rpc(helper, 'sena_append_field_log', { p_incident_id: incident, p_text: text })),
  )
  assert.ok(results.every((r) => r.data?.ok === true))
  const [order] = await t.query('select field_logs from public.sena_dispatch_orders where id = $1', [data.order.id])
  assert.deepEqual(order.field_logs.slice(1).map((e) => e.text).sort(), ['first', 'second', 'third'])
  assert.equal(new Set(order.field_logs.map((e) => e.id)).size, order.field_logs.length, 'entry ids are unique')
  assert.equal((await t.rpc(helper, 'sena_append_field_log', { p_incident_id: incident, p_text: '' })).data.code, 'invalid_input')
})

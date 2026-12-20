// The Phase 2 recovery script (supabase/rollback/, never applied automatically)
// restores pre-Phase-2 behaviour while keeping every Phase 2 row and all audit
// history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { niriksha } from './support/niriksha.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

const PHASE_2 = '20261220000500'
// The recovery script undoes Phase 2 as it shipped, so the test stops at the migration after it;
// later migrations build on Phase 2 and are not what this script restores.
const AFTER_PHASE_2 = '20261221000100'
const RECOVERY = new URL('../supabase/rollback/20261220000500_niriksha_consolidation_disable.sql', import.meta.url)
const REPLACED = ['agent_action_scope', 'agent_check_guards', 'agent_incident_context', 'agent_run_action']
const PHASE_2_TABLES = ['niriksha_incidents', 'niriksha_incident_reports', 'niriksha_match_candidates',
  'niriksha_incident_priority_overrides', 'niriksha_primary_history', 'niriksha_dispatch_links']

async function behaviour(t) {
  const defs = {}
  for (const name of REPLACED) {
    defs[name] = (await t.query(`select pg_get_functiondef(p.oid) as d from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                 where n.nspname = 'public' and p.proname = $1`, [name]))[0].d
  }
  return {
    defs,
    routes: (await t.query('select event_type, agent from public.agent_routes order by 1, 2')).map((r) => `${r.event_type}>${r.agent}`),
    triggers: (await t.query(`select event_object_table || '.' || trigger_name as t from information_schema.triggers
                              where event_object_table in ('sanket_reports', 'sena_dispatch_orders', 'medha_incident_analysis', 'medha_priority_overrides')
                              group by 1 order by 1`)).map((r) => r.t),
    registry: (await t.query(`select responsibility from public.agent_registry where agent = 'NIRIKSHA'`))[0].responsibility,
  }
}

const workerDb = (t) => ({ rpc: async (name, args) => {
  const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.join(',')}}` : v]))
  const result = await t.rpc(null, name, converted, 'service_role')
  if (result.error) throw new Error(`${name}: ${result.error.message}`)
  return result.data
} })

const counts = async (t, tables) => Object.fromEntries(await Promise.all(tables.map(async (table) =>
  [table, (await t.query(`select count(*)::int as n from public.${table}`))[0].n])))

test('the recovery script restores pre-Phase-2 behaviour and keeps all history', async () => {
  const t = await createTestDb({ stopBefore: PHASE_2 })
  const baseline = await behaviour(t)
  await t.applyRemaining(AFTER_PHASE_2)
  assert.notDeepEqual(await behaviour(t), baseline, 'Phase 2 changed behaviour')

  // Use Phase 2: a linked pair, a dispatch and an executed Phase 2 action in the audit trail.
  const n = niriksha(t)
  const victim = await t.createUser()
  const helper = await t.createUser({ role: 'helper' })
  const run = await n.run()
  const a = await n.report(run, victim, { summary: 'Temple school roof boat ladder crowd' })
  const b = await n.report(run, victim, { kmNorth: 0.1, summary: 'Temple school roof boat ladder crowd' })
  // Today's worker needs functions added after Phase 2, so only the first report is consolidated by
  // it here; the second is linked through the Phase 2 interface itself (the same proposal NIRIKSHA makes).
  await runUntilIdle({ db: workerDb(t), composer: templateComposer, worker: 'w', agents: ['NIRIKSHA'] })
  await t.query(`update public.agent_tasks set status = 'dead' where agent = 'NIRIKSHA' and status = 'pending'`)
  const linked = (await t.rpc(null, 'agent_propose_action', { p_task_id: null, p_agent: 'NIRIKSHA', p_action_type: 'niriksha.consolidate_report', p_target_id: b,
    p_args: { reportId: b, decision: 'link', incidentId: (await n.membership(a)).incident_id, score: 0.9, candidates: [] },
    p_rationale: 'Same place and description as the first report.', p_idempotency_key: `rollback-test-link-${b}` }, 'service_role')).data
  assert.equal(linked?.ok, true, JSON.stringify(linked))
  const executed = await t.query(`select target_id from public.agent_actions where action_type = 'niriksha.consolidate_report' and status = 'executed' order by id`)
  assert.deepEqual(executed.map((r) => r.target_id).sort(), [a, b].sort(), 'Phase 2 actions are in the audit trail') // ids are random UUIDs: compare as sets
  assert.equal((await n.membership(b)).incident_id, (await n.membership(a)).incident_id)
  await t.query(`update public.sanket_reports set verification_status = 'verified', verified_at = now(), verified_by_agent = 'TATPAR agent' where id = $1`, [a])
  const unitBefore = (await n.service('sim_create_unit', { p_run_id: run, p_unit: { name: 'U1', agency: 'SDRF', capabilities: ['water_rescue'],
    location: { label: 'b', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.34, longitude: 74.74 } } })).data
  assert.equal((await t.query(`select public.sena_commit_assignment_core(null, 'agent', 'RAKSHA agent', $1, $2, 'high', 'Go') as r`, [a, unitBefore]))[0].r.ok, true)
  const history = await counts(t, [...PHASE_2_TABLES, 'agent_events', 'agent_actions', 'agent_tasks', 'sena_dispatch_orders', 'sandesh_messages'])
  assert.ok(history.niriksha_incident_reports >= 2 && history.niriksha_dispatch_links === 1)

  await t.db.exec(await readFile(RECOVERY, 'utf8'))

  assert.deepEqual(await behaviour(t), baseline, 'functions, routes, triggers and registry as before Phase 2')
  assert.deepEqual(await counts(t, Object.keys(history)), history, 'nothing deleted')
  const policies = await t.query(`select action_type, mode_real, mode_simulated from public.execution_policies
    where action_type in ('niriksha.consolidate_report', 'niriksha.replace_primary', 'tatpar.review_incident_priority', 'raksha.review_response')`)
  assert.equal(policies.length, 4)
  assert.ok(policies.every((p) => p.mode_real === 'shadow' && p.mode_simulated === 'shadow'))

  // Helpers can no longer change incidents.
  const { error } = await t.rpc(helper, 'niriksha_unlink_report', { p_report_id: b, p_reason: 'Different building nearby' })
  assert.match(error?.message ?? '', /permission denied/)

  // A new report goes to TATPAR as before, gets no incident, and is assessed by the worker.
  const fresh = await t.createReport(victim, { summary: 'After the rollback' })
  const tasks = await t.query(`select t.agent from public.agent_tasks t join public.agent_events e on e.id = t.event_id
                               where e.aggregate_id = $1 and e.event_type = 'incident.reported'`, [fresh])
  assert.deepEqual(tasks.map((r) => r.agent), ['TATPAR'])
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_incident_reports where report_id = $1', [fresh]))[0].n, 0)
  await runUntilIdle({ db: workerDb(t), composer: templateComposer, worker: 'w', agents: ['TATPAR'] })
  assert.equal((await t.query('select count(*)::int as n from public.medha_incident_analysis where report_id = $1', [fresh]))[0].n, 1)

  // Dispatch still works and creates no incident link.
  await t.verifyReport(helper, fresh)
  const unitAfter = await t.createUnit()
  const order = await t.rpc(helper, 'sena_commit_assignment', { p_incident_id: fresh, p_unit_id: unitAfter, p_priority: 'high', p_mission_brief: 'Go' })
  assert.equal(order.data.ok, true, JSON.stringify(order))
  assert.equal((await t.query('select count(*)::int as n from public.niriksha_dispatch_links where order_id = $1', [order.data.order.id]))[0].n, 0)
  await t.db.close()
})

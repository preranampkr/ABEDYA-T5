// Phase 1 regression tests: re-assessments must not flood the agent queue, and
// 'superseded' agent tasks are terminal. Runs against the real migrations.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTestDb } from './support/supabaseTestDb.mjs'

let t
let helper
let citizen

before(async () => {
  t = await createTestDb()
  helper = await t.createUser({ role: 'helper', displayName: 'Helper Asha' })
  citizen = await t.createUser()
})

after(async () => {
  await t?.db.close()
})

const service = (name, args) => t.rpc(null, name, args, 'service_role')

async function assessedEvents(reportId) {
  return (await t.query(
    `select count(*)::int as n from public.agent_events where event_type = 'incident.assessed' and aggregate_id = $1`,
    [reportId],
  ))[0].n
}

async function refresh(reportId) {
  const { error } = await t.rpc(helper, 'refresh_medha_analyses', { p_report_ids: `{${reportId}}` })
  assert.equal(error, null)
}

test('re-assessing an unchanged report creates no events or tasks', async () => {
  const id = await t.createReport(citizen)
  await refresh(id)
  assert.equal(await assessedEvents(id), 1, 'the first assessment is announced')
  const [{ before: tasksBefore }] = await t.query('select count(*)::int as before from public.agent_tasks')
  const [{ at: firstAt }] = await t.query('select assessed_at::text as at from public.medha_incident_analysis where report_id = $1', [id])

  await refresh(id)
  await refresh(id)

  assert.equal(await assessedEvents(id), 1, 'unchanged re-assessments are silent')
  assert.equal((await t.query('select count(*)::int as n from public.agent_tasks'))[0].n, tasksBefore)
  const [{ at: lastAt }] = await t.query('select assessed_at::text as at from public.medha_incident_analysis where report_id = $1', [id])
  assert.notEqual(lastAt, firstAt, 'the stored assessment is still refreshed')
})

test('a re-assessment that changes the priority inputs creates exactly one event', async () => {
  const id = await t.createReport(citizen, { urgency: 'low', assistanceNeeds: [] })
  await refresh(id)
  const [before] = await t.query('select score from public.medha_incident_analysis where report_id = $1', [id])

  // The source report changes (as an assigned helper's urgency update would).
  await t.query(`update public.sanket_reports set urgency = 'critical' where id = $1`, [id])
  await refresh(id)
  await refresh(id)

  const [afterChange] = await t.query('select score from public.medha_incident_analysis where report_id = $1', [id])
  assert.notEqual(afterChange.score, before.score, 'urgency changes the score')
  assert.equal(await assessedEvents(id), 2, 'one event for the first assessment, one for the change')
  const tasks = await t.query(
    `select t.agent from public.agent_tasks t join public.agent_events e on e.id = t.event_id
     where e.event_type = 'incident.assessed' and e.aggregate_id = $1 order by e.id, t.agent`, [id])
  assert.deepEqual(tasks.map((row) => row.agent), ['SANDESH', 'TATPAR', 'SANDESH', 'TATPAR'], 'routing is unchanged')
})

async function pendingTasks(count) {
  const ids = []
  for (let i = 0; i < count; i++) {
    const id = await t.createReport(citizen)
    await refresh(id)
  }
  const rows = await t.query(`select t.id::text as id from public.agent_tasks t where t.status = 'pending' order by t.id desc limit $1`, [count])
  ids.push(...rows.map((row) => row.id))
  return ids.sort((a, b) => Number(a) - Number(b))
}

const ids = (list) => `{${list.join(',')}}`
const REASON = 'Created by page-load re-assessment; never executed'

test('superseding is all-or-nothing on an exact list of pending tasks', async () => {
  const targets = await pendingTasks(2)
  const statusOf = async () => (await t.query(
    `select status from public.agent_tasks where id = any($1::bigint[]) order by id`, [ids(targets)])).map((r) => r.status)

  // Wrong expected count, duplicates, a short reason, or a non-pending id: nothing changes.
  for (const [args, expected] of [
    [{ p_task_ids: ids(targets), p_expected_count: targets.length + 1, p_reason: REASON }, /Expected/],
    [{ p_task_ids: ids([targets[0], targets[0]]), p_expected_count: 2, p_reason: REASON }, /duplicates/],
    [{ p_task_ids: ids(targets), p_expected_count: targets.length, p_reason: 'short' }, /reason/],
  ]) {
    const { error } = await service('agent_supersede_tasks', args)
    assert.match(error?.message ?? '', expected)
  }
  const [extra] = await pendingTasks(1)
  await t.query(`update public.agent_tasks set status = 'succeeded' where id = $1`, [extra])
  const finished = extra
  const mixed = await service('agent_supersede_tasks', {
    p_task_ids: ids([...targets, finished]), p_expected_count: targets.length + 1, p_reason: REASON,
  })
  assert.match(mixed.error?.message ?? '', /nothing was changed/)
  assert.deepEqual(await statusOf(), targets.map(() => 'pending'))

  const eventsBefore = (await t.query('select count(*)::int as n from public.agent_events'))[0].n
  const auditBefore = (await t.query('select count(*)::int as n from public.audit_records'))[0].n
  const ok = await service('agent_supersede_tasks', { p_task_ids: ids(targets), p_expected_count: targets.length, p_reason: REASON })
  assert.equal(ok.error, null)
  assert.equal(ok.data.superseded, targets.length)
  assert.deepEqual(await statusOf(), targets.map(() => 'superseded'))
  assert.equal((await t.query('select count(*)::int as n from public.agent_events'))[0].n, eventsBefore, 'events are preserved')
  const audit = await t.query(`select changed_fields from public.audit_records where action = 'agent_tasks_superseded'`)
  assert.equal(audit.length, 1)
  assert.deepEqual(audit[0].changed_fields.task_ids.map(String), targets)
  assert.equal((await t.query('select count(*)::int as n from public.audit_records'))[0].n, auditBefore + 1, 'history is only appended')

  // Superseding the same list again is refused, because they are no longer pending.
  const again = await service('agent_supersede_tasks', { p_task_ids: ids(targets), p_expected_count: targets.length, p_reason: REASON })
  assert.match(again.error?.message ?? '', /nothing was changed/)
})

test('superseded tasks can never run again, by any path', async () => {
  const targets = await pendingTasks(1)
  // Clear every other pending task out of the way so claiming would pick ours.
  await t.query(`update public.agent_tasks set status = 'succeeded' where status = 'pending' and id <> all($1::bigint[])`, [ids(targets)])
  assert.equal((await service('agent_supersede_tasks', { p_task_ids: ids(targets), p_expected_count: targets.length, p_reason: REASON })).error, null)

  const claimed = await service('agent_claim_tasks', { p_worker: 'w', p_agents: '{NIRIKSHA,TATPAR,RAKSHA,SANDESH}', p_limit: 100, p_lease_seconds: 30 })
  assert.deepEqual(claimed.data, [], 'never claimed')
  for (const id of targets) {
    assert.equal((await service('agent_complete_task', { p_task_id: id, p_worker: 'w', p_output: {} })).data, false)
    assert.equal((await service('agent_fail_task', { p_task_id: id, p_worker: 'w', p_error: 'x', p_retryable: true })).data, 'not_owner')
  }

  // Even a privileged direct update (retry reset, lease takeover) is rejected by the guard trigger.
  for (const sql of [
    `update public.agent_tasks set status = 'pending', superseded_at = null, superseded_reason = null where id = $1`,
    `update public.agent_tasks set status = 'running', lease_owner = 'w2', lease_expires_at = now() - interval '1 minute', superseded_at = null, superseded_reason = null where id = $1`,
    `update public.agent_tasks set run_after = now(), attempt = 0 where id = $1`,
  ]) {
    await assert.rejects(t.query(sql, [targets[0]]), /superseded and can never change/)
  }
  const [row] = await t.query('select status, superseded_reason from public.agent_tasks where id = $1', [targets[0]])
  assert.deepEqual(row, { status: 'superseded', superseded_reason: REASON })
})

test('only the service role may supersede tasks', async () => {
  const { error } = await t.rpc(helper, 'agent_supersede_tasks', { p_task_ids: '{1}', p_expected_count: 1, p_reason: REASON })
  assert.ok(error, 'helpers cannot call it')
  const { error: anonError } = await t.rpc(null, 'agent_supersede_tasks', { p_task_ids: '{1}', p_expected_count: 1, p_reason: REASON }, 'anon')
  assert.ok(anonError, 'anonymous callers cannot call it')
})

test('the TATPAR page loads without writing; re-assessment is a single-incident action', () => {
  const page = readFileSync(new URL('../src/features/medha/MedhaPage.tsx', import.meta.url), 'utf8')
  const calls = [...page.matchAll(/saveAnalyses\(([^)]*)\)/g)].map((match) => match[1])
  assert.deepEqual(calls, ['[{ reportId }]'], 'the only write is the explicit Re-assess action for one report')
  assert.doesNotMatch(page, /refresh_medha_analyses/)
})

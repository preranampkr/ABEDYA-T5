// Structured execution log: one JSON record per task with its event, proposals, judgement and
// outcome, including failures and retries; a broken logger never breaks a task.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

let t
let citizen
before(async () => {
  t = await createTestDb()
  citizen = await t.createUser()
})
after(async () => t?.db.close())

const agentDb = (failOn = null) => ({
  async rpc(name, args) {
    if (name === failOn) throw new Error(`simulated outage in ${name}`)
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${x}"`).join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  },
})

const submit = async (summary) => (await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: `trace-${summary.replace(/\W/g, '')}`, p_simulation_run_id: null, p_report: {
  reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary, details: summary,
  location: { label: 'Ward', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.34, longitude: 74.74 },
  reporter: { name: 'R', phone: '+919800000001', contactPreference: 'phone' } } })).data

test('every task leaves one JSON record: event, proposals with status and mode, outcome and latency', async () => {
  const sub = await submit('Water entering the school compound near the river')
  assert.equal(sub.ok, true, JSON.stringify(sub))
  const records = []
  const r = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'trace-worker', trace: (x) => records.push(JSON.parse(JSON.stringify(x))) })
  assert.equal(records.length, r.claimed, 'one record per claimed task')
  const consolidate = records.find((x) => x.proposals.some((p) => p.actionType === 'niriksha.consolidate_report' && p.targetId === sub.reportId))
  assert.ok(consolidate, 'NIRIKSHA consolidation traced')
  assert.equal(consolidate.agent, 'NIRIKSHA')
  assert.equal(consolidate.outcome, 'succeeded')
  assert.equal(consolidate.event.aggregateId, sub.reportId)
  const p = consolidate.proposals.find((x) => x.actionType === 'niriksha.consolidate_report')
  assert.ok(p.actionId && p.status && p.mode, JSON.stringify(p))
  assert.ok(typeof consolidate.ms === 'number' && consolidate.at && consolidate.correlationId)
  // The trace agrees with the database record of the same action.
  const [row] = await t.query('select status, resolved_mode from public.agent_actions where id = $1', [p.actionId])
  assert.deepEqual([row.status, row.resolved_mode], [p.status, p.mode])
})

test('a failure is traced with its error and retry decision, and the task is retried, not lost', async () => {
  await submit('Family stranded on a rooftop behind the temple')
  const records = []
  await runUntilIdle({ db: agentDb('agent_propose_action'), composer: templateComposer, worker: 'trace-worker', trace: (x) => records.push(x) }, 1)
  const failed = records.filter((x) => x.outcome === 'failed')
  assert.ok(failed.length > 0)
  assert.match(failed[0].error, /simulated outage/)
  assert.equal(failed[0].retryable, true)
  assert.equal(failed[0].retry, 'pending', 'scheduled for another attempt with backoff')
  const again = []
  await t.query(`update public.agent_tasks set run_after = now() - interval '1 second' where status = 'pending'`) // skip the backoff wait
  await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'trace-worker', trace: (x) => again.push(x) })
  assert.ok(again.some((x) => x.taskId === failed[0].taskId && x.outcome === 'succeeded' && x.attempt > failed[0].attempt), 'the same task succeeds on a later attempt')
})

test('a logger that throws never breaks a task', async () => {
  await submit('Road to the hospital cut off by water at the bridge')
  const r = await runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'trace-worker', trace: () => { throw new Error('disk full') } })
  assert.equal(r.failed, 0)
  assert.ok(r.succeeded > 0)
})

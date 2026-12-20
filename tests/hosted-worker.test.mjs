// Hosted worker: the secret check, a bounded run that empties the queue, overlapping runs that never
// process a task twice, a crashed run whose tasks are finished by the next, and feeds that cannot stop it.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { tick } from '../worker/tick.ts'
import { templateComposer } from '../worker/composer.ts'
import { authorised } from '../api/worker/tick.ts'

let t
let citizen
before(async () => {
  t = await createTestDb()
  citizen = await t.createUser()
})
after(async () => t?.db.close())

const agentDb = (crashAfter = Infinity) => {
  let completed = 0
  return {
    async rpc(name, args) {
      if (name === 'agent_complete_task' && ++completed > crashAfter) throw new Error('the host stopped the function')
      if (name === 'agent_fail_task' && completed > crashAfter) throw new Error('the host stopped the function') // dead hosts report nothing
      const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${x}"`).join(',')}}` : v]))
      const { data, error } = await t.rpc(null, name, converted, 'service_role')
      if (error) throw new Error(`${name}: ${error.message}`)
      return data
    },
  }
}
const submit = async (summary) => (await t.rpc(citizen, 'ops_submit_report', { p_idempotency_key: `hosted-${summary.replace(/\W/g, '')}`, p_simulation_run_id: null, p_report: {
  reportType: 'sos', category: 'flooding', urgency: 'high', assistanceNeeds: ['rescue'], summary, details: summary,
  location: { label: 'Ward', locality: 'Udupi', taluk: 'Udupi', district: 'Udupi', latitude: 13.34, longitude: 74.74 },
  reporter: { name: 'R', phone: '+919800000002', contactPreference: 'phone' } } })).data
const queue = async () => Object.fromEntries((await t.query('select status, count(*)::int n from public.agent_tasks group by status')).map((r) => [r.status, r.n]))

test('only the exact long secret is accepted', () => {
  const secret = 'a'.repeat(40)
  assert.equal(authorised(`Bearer ${secret}`, secret), true)
  assert.equal(authorised(`Bearer ${secret}x`, secret), false)
  assert.equal(authorised(secret, secret), false, 'bearer scheme required')
  assert.equal(authorised(undefined, secret), false)
  assert.equal(authorised('Bearer short', 'short'), false, 'a short secret switches the endpoint off')
})

test('one bounded run takes a report through the agents until the queue is idle', async () => {
  await submit('Water rising inside the primary school near the river')
  const r = await tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-test' })
  assert.equal(r.idle, true)
  assert.equal(r.failed, 0)
  assert.ok(r.succeeded > 0)
  assert.equal((await queue()).pending ?? 0, 0)
})

test('the budget stops new cycles; the rest waits for the next run', async () => {
  await submit('Elderly couple stuck on the first floor at the market')
  let clock = 0
  const r = await tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-test', budgetMs: 1, now: () => (clock += 5) })
  assert.equal(r.cycles, 0, 'no cycle starts once the budget is spent')
  const r2 = await tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-test' })
  assert.equal(r2.idle, true)
})

test('overlapping runs never process the same task twice', async () => {
  await submit('Bus stranded in water on the highway near the bridge')
  await submit('Shop owner trapped by water rising in the bazaar street')
  const traces = []
  const [a, b] = await Promise.all([
    tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-a', trace: (x) => traces.push(x) }),
    tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-b', trace: (x) => traces.push(x) }),
  ])
  const ids = traces.filter((x) => x.outcome === 'succeeded').map((x) => x.taskId)
  assert.equal(new Set(ids).size, ids.length, 'each task succeeded exactly once')
  assert.equal(a.failed + b.failed, 0)
  const dup = await t.query(`select idempotency_key, count(*)::int n from public.agent_actions group by 1 having count(*) > 1`)
  assert.deepEqual(dup, [], 'no action recorded twice')
})

test('a run that dies mid-task: the lease expires and the next run finishes it, with no duplicate action', async () => {
  await submit('Fisherman family cut off on the island near the estuary')
  await assert.rejects(tick({ db: agentDb(0), composer: templateComposer, worker: 'vercel-crashed' }), /host stopped/)
  const stuck = await t.query(`select id from public.agent_tasks where status = 'running' and lease_owner = 'vercel-crashed'`)
  assert.equal(stuck.length, 1, 'the task is held by the dead run')
  const actionsBefore = (await t.query('select count(*)::int n from public.agent_actions'))[0].n
  await t.query(`update public.agent_tasks set lease_expires_at = now() - interval '1 second' where id = $1`, [stuck[0].id]) // time passes
  const r = await tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-next' })
  assert.equal(r.failed, 0)
  const [task] = await t.query('select status, attempt from public.agent_tasks where id = $1', [stuck[0].id])
  assert.equal(task.status, 'succeeded')
  assert.ok(task.attempt >= 2, 'finished on a later attempt')
  const dup = await t.query(`select idempotency_key from public.agent_actions group by 1 having count(*) > 1`)
  assert.deepEqual(dup, [])
  assert.ok((await t.query('select count(*)::int n from public.agent_actions'))[0].n >= actionsBefore)
})

test('feeds that fail completely never stop the agents', async () => {
  await submit('Water entering houses in the low lying colony by the canal')
  const r = await tick({ db: agentDb(), composer: templateComposer, worker: 'vercel-test', feeds: true, fetch: async () => { throw new Error('offline') } })
  assert.equal(r.feeds.recorded, 0)
  assert.ok(r.succeeded > 0)
  assert.equal(r.idle, true)
})

// Optional local embeddings for NIRIKSHA (worker/semantic/embeddings.ts): advisory evidence only.
// A stand-in model server on 127.0.0.1 replaces the real model; nothing leaves the machine.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { cosine, embeddingsClientFromEnv, semanticEvidence } from '../worker/semantic/embeddings.ts'

let t
let owners = []
let server
let mode = 'ok'
let base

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
const worker = () => runUntilIdle({ db: agentDb(), composer: templateComposer, worker: 'emb-worker', log: () => {} })

before(async () => {
  t = await createTestDb()
  owners = [await t.createUser({ role: 'victim', displayName: 'A' }), await t.createUser({ role: 'victim', displayName: 'B' })]
  await t.query(`update public.autonomy_controls set global_mode_cap = 'supervised'`)
  // Every text gets the same vector, so similarity is 1.0: the strongest possible signal.
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (mode === 'broken') { res.statusCode = 500; res.end('{}'); return }
      const { texts } = JSON.parse(body)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ model: 'stand-in-encoder', revision: 'test-1', vectors: texts.map(() => [0.6, 0.8, 0]) }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => { delete process.env.NIRIKSHA_EMBEDDINGS_URL; server?.close(); await t?.db.close() })

test('inference stays on this machine; unavailable models degrade to rules only', async () => {
  assert.equal(embeddingsClientFromEnv({}), null, 'not configured: no client')
  assert.equal(embeddingsClientFromEnv({ NIRIKSHA_EMBEDDINGS_URL: 'https://models.example.com' }), null, 'remote services are refused')
  assert.ok(embeddingsClientFromEnv({ NIRIKSHA_EMBEDDINGS_URL: base }))
  assert.equal(cosine([1, 0], [0, 1]), 0)
  assert.equal(Math.round(cosine([1, 2], [2, 4]) * 1000) / 1000, 1)
  const none = await semanticEvidence(null, 'x', [{ reportId: 'SNK-1', text: 'y' }])
  assert.deepEqual(none, { available: false, reason: 'no local embedding model configured' })
  const bad = await semanticEvidence({ embed: async () => { throw new Error('connection refused') } }, 'x', [{ reportId: 'SNK-1', text: 'y' }])
  assert.equal(bad.available, false)
  assert.match(bad.reason, /connection refused/)
})

test('similarity is recorded as advisory evidence and never changes the decision', async () => {
  const loc = (d) => ({ label: 'x', locality: 'Emb ward', taluk: 'Udupi', district: 'Udupi', latitude: 9.7 + d / 111, longitude: 77.3 })
  const a = await t.createReport(owners[0], { summary: 'Help needed, water rising', details: 'Water at the door.', location: loc(0) })
  await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'NIRIKSHA agent', $1, 'new', null)`, [a])
  const b = await t.createReport(owners[1], { summary: 'Water rising near the road', details: 'Water at the door.', location: loc(0.5) })
  const [{ m }] = await t.query('select public.niriksha_match_report($1) as m', [b])
  assert.equal(m.decision, 'review', 'rules: two vague reports go to a person')

  process.env.NIRIKSHA_EMBEDDINGS_URL = base
  mode = 'ok'
  await worker()
  const [p] = await t.query(`select args, rationale from public.agent_actions where target_id = $1 and action_type = 'niriksha.consolidate_report'`, [b])
  assert.equal(p.args.decision, 'review', 'a similarity of 1.0 does not turn a review into a link')
  assert.equal(p.args.semantic.available, true)
  assert.equal(p.args.semantic.model, 'stand-in-encoder')
  assert.deepEqual(p.args.semantic.similarities, [{ reportId: a, cosine: 1 }])
  assert.match(p.rationale, /Semantic similarity \(advisory, local model stand-in-encoder\)/)

  // The model breaks: same decision, the reason is recorded, nothing fails.
  const c = await t.createReport(owners[1], { summary: 'Water at the gate, help', details: 'Water at the door.', location: loc(0.6) })
  mode = 'broken'
  const run = await worker()
  assert.equal(run.failed ?? 0, 0)
  const [q] = await t.query(`select args, rationale from public.agent_actions where target_id = $1 and action_type = 'niriksha.consolidate_report'`, [c])
  assert.equal(q.args.semantic.available, false)
  assert.match(q.args.semantic.reason, /HTTP 500/)
  assert.match(q.rationale, /Semantic model not used .*; rules only\./)
  delete process.env.NIRIKSHA_EMBEDDINGS_URL
})

// The public Companion demo (/companion, /companion/victim, /companion/responder):
// simulated data in the browser only, the same rules as the live API, and a clean
// separation from the Command Centre and its authentication.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createDemoSource, DEMO_TIMELINE } from '../src/features/companion/demoSource.ts'

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) } }
const clock = (start = Date.parse('2026-12-19T10:00:00Z')) => { let t = start; return { now: () => t, advance: (s) => { t += s * 1000 } } }
const draft = (o = {}) => ({
  reportType: 'sos', category: 'flooding', urgency: 'critical', assistanceNeeds: ['rescue'], summary: 'Water rising in our house', details: '',
  location: { label: '', locality: 'Hangarkatta', taluk: 'Brahmavar', district: 'Udupi', source: 'manual' },
  reportedImpacts: { peopleTrapped: 3 }, reporter: { name: '', phone: '', contactPreference: 'phone' }, ...o,
})
const refusal = async (p) => { try { await p } catch (e) { return { status: e.status, code: e.code, details: e.details } } assert.fail('expected a refusal') }

test('the demo source makes no network calls', async () => {
  const original = globalThis.fetch
  globalThis.fetch = () => { throw new Error('network call from the demo') }
  try {
    const s = createDemoSource({ storage: memory() })
    await s.serviceStatus(); await s.health(); await s.context({ locality: 'Kota', district: 'Udupi' })
    const r = await s.submitReport(draft()); await s.myReports()
    const [a] = await s.assignments('live_demo')
    await s.fieldUpdate({ incidentId: a.reportId, expectedOrderId: a.order.id, status: 'en_route', datasetMode: 'live_demo' })
    assert.match(r.reportId, /^DEMO-/)
  } finally { globalThis.fetch = original }
  const src = readFileSync(new URL('../src/features/companion/demoSource.ts', import.meta.url), 'utf8')
  const runtimeImports = [...src.matchAll(/^import (?!type )[^\n]*from '([^']+)'/gm)].map((m) => m[1])
  assert.deepEqual(runtimeImports, ['./errors.ts'], 'only the error class is imported at runtime: no API client, Supabase or fetch')
  assert.doesNotMatch(src, /fetch\(|supabase|apiClient|XMLHttpRequest/)
})

test('victim: a demo report moves through every stage on a clock, and a resend replays', async () => {
  const c = clock()
  const s = createDemoSource({ storage: memory(), now: c.now })
  const first = await s.submitReport(draft())
  assert.equal(first.replayed, false)
  const again = await s.submitReport(draft())
  assert.deepEqual([again.reportId, again.replayed], [first.reportId, true], 'the same report is never stored twice')
  const stage = async () => { const [r] = await s.myReports(); return [r.verification, r.response?.stage ?? null, r.status] }
  assert.deepEqual(await stage(), ['pending', null, 'submitted'])
  c.advance(DEMO_TIMELINE.verified); assert.deepEqual(await stage(), ['verified', null, 'submitted'])
  c.advance(DEMO_TIMELINE.dispatched - DEMO_TIMELINE.verified); assert.deepEqual(await stage(), ['verified', 'dispatched', 'in_progress'])
  c.advance(DEMO_TIMELINE.enRoute - DEMO_TIMELINE.dispatched); assert.equal((await stage())[1], 'en_route')
  c.advance(DEMO_TIMELINE.onScene - DEMO_TIMELINE.enRoute); assert.equal((await stage())[1], 'on_scene')
  c.advance(DEMO_TIMELINE.resolved - DEMO_TIMELINE.onScene)
  const [done] = await s.myReports()
  assert.deepEqual([done.status, done.response.stage, done.response.field.rescuedCount], ['resolved', 'resolved', 3])
  assert.equal((await refusal(s.submitReport(draft({ summary: ' ' })))).code, 'invalid_report')
  const ctx = await s.context({ locality: 'Hangarkatta', district: 'Udupi' })
  assert.equal(ctx.basis, 'locality')
  assert.match(ctx.weather.source, /demo/i, 'demo weather is labelled as simulated')
})

test('responder: the same leases as the live API, and rescued closes the dispatch', async () => {
  const s = createDemoSource({ storage: memory() })
  const list = await s.assignments('live_demo')
  assert.ok(list.every((a) => a.simulated && a.summary.startsWith('[DEMO]')), 'every demo incident is marked as simulated')
  const a = list.find((x) => x.order && x.supplies)
  const base = { incidentId: a.reportId, expectedOrderId: a.order.id, datasetMode: 'live_demo' }

  assert.equal((await refusal(s.fieldUpdate({ ...base, expectedOrderId: 'DSP-OLD', status: 'on_scene' }))).code, 'stale_order')
  assert.equal((await refusal(s.fieldUpdate({ ...base, status: 'blocked', note: '' }))).code, 'invalid_input')
  const blocked = await s.fieldUpdate({ ...base, status: 'blocked', note: 'Bridge under water' })
  assert.equal(blocked.order.status, a.order.status, 'blocked records a field report without changing the stage')
  assert.equal((await s.assignments('live_demo')).find((x) => x.reportId === a.reportId).field.status, 'blocked')

  const sup = { ...base, status: null, supplies: { life_jackets: 6 }, expectedSuppliesVersion: a.supplies.version }
  const saved = await s.fieldUpdate(sup)
  assert.deepEqual([saved.supplies.version, saved.supplies.items.life_jackets, saved.replayed], [a.supplies.version + 1, 6, false])
  assert.equal((await s.fieldUpdate(sup)).replayed, true, 'an identical retry replays instead of applying twice')
  const stale = await refusal(s.fieldUpdate({ ...sup, supplies: { life_jackets: 2 } }))
  assert.deepEqual([stale.status, stale.code, stale.details.currentVersion], [409, 'stale_supplies', a.supplies.version + 1])

  const rescued = await s.fieldUpdate({ ...base, status: 'rescued', rescuedCount: 2 })
  assert.deepEqual([rescued.order.status, rescued.unitStatus], ['resolved', 'available'])
  assert.equal((await refusal(s.fieldUpdate({ ...base, status: 'en_route' }))).code, 'no_active_dispatch')
  const waiting = list.find((x) => !x.order)
  assert.equal((await refusal(s.fieldUpdate({ incidentId: waiting.reportId, expectedOrderId: 'x', status: 'en_route', datasetMode: 'live_demo' }))).code, 'no_active_dispatch')
})

test('demo state survives a reload in the same tab and is independent per tab', async () => {
  const tab = memory()
  const one = createDemoSource({ storage: tab })
  const { reportId } = await one.submitReport(draft())
  assert.equal((await createDemoSource({ storage: tab }).myReports())[0].id, reportId)
  assert.equal((await createDemoSource({ storage: memory() }).myReports()).length, 0)
})

test('routing: Command Centre and its sign-in are unchanged; the companion is separate, practice is simulated', () => {
  const router = readFileSync(new URL('../src/app/router.tsx', import.meta.url), 'utf8')
  const route = (path) => router.split('\n').find((l) => l.includes(`path: '${path}'`)) ?? ''
  assert.match(router, /path: '\/',\s*element: <LandingPage \/>/, '/ still opens the existing ABHEDYA entry page')
  assert.match(router.slice(router.indexOf("path: '/ops'")), /^path: '\/ops',\s*element: <RequireRole role=\{\['helper', 'admin'\]\}><OpsLayout \/><\/RequireRole>/)
  assert.match(route('/companion'), /element: <CompanionSelect \/>/)
  assert.match(route('/companion/victim'), /<CompanionPublicVictim \/>/, 'public reporting, no registration screen')
  assert.match(route('/companion/responder'), /RequireRole role=\{\['helper', 'admin'\]\}><CompanionApp \/>/, 'responders must sign in')
  assert.match(route('/companion/practice/victim'), /<CompanionDemo mode="victim" \/>/)
  assert.match(route('/companion/practice/responder'), /<CompanionDemo mode="responder" \/>/)
  for (const p of ['/companion', '/companion/victim', '/companion/practice/victim', '/companion/practice/responder']) assert.doesNotMatch(route(p), /RequireRole/)
  assert.match(route('/companion/live'), /RequireRole role=\{\['victim', 'helper', 'admin'\]\}><CompanionApp \/>/, 'the live companion still needs sign-in')
  for (const p of ['/admin/users', '/admin/agents']) assert.match(route(p), /RequireRole role="admin"/)

  const dir = new URL('../src/features/companion/', import.meta.url)
  for (const f of readdirSync(dir).filter((n) => /\.tsx?$/.test(n))) {
    assert.doesNotMatch(readFileSync(new URL(f, dir), 'utf8'), /from '\.\.\/ops|features\/ops|to="\/ops|'\/ops'/, `${f} must not reach into the Command Centre`)
  }
  const opsDir = new URL('../src/features/ops/', import.meta.url)
  const opsFiles = readdirSync(opsDir, { recursive: true }).filter((n) => /\.tsx?$/.test(n))
  for (const f of opsFiles) assert.doesNotMatch(readFileSync(new URL(f, opsDir), 'utf8'), /features\/companion|\.\.\/companion/, `ops/${f} must not import the Companion`)
  for (const f of ['CompanionDemo.tsx', 'CompanionSelect.tsx']) {
    const src = readFileSync(new URL(f, dir), 'utf8')
    assert.doesNotMatch(src, /from '\.\/api'|apiClient|lib\/supabase|useAuth|publicVictim/, `${f} uses no live API, Supabase client or account`)
  }
  // The public reporter has its own client and storage key and never the service role.
  const pub = readFileSync(new URL('publicVictim.ts', dir), 'utf8')
  assert.match(pub, /publicReporterClient/)
  assert.doesNotMatch(pub, /service_role|SERVICE_ROLE|from '\.\.\/\.\.\/lib\/supabase'.*\bsupabase\b,/)
  const lib = readFileSync(new URL('../src/lib/supabase.ts', import.meta.url), 'utf8')
  assert.match(lib, /storageKey: 'abhedya-public-reporter'/)
  assert.doesNotMatch(lib, /SERVICE_ROLE/)
})

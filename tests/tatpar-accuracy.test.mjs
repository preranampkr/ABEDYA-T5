// TATPAR triage accuracy on labelled reports (tests/fixtures/tatpar-cases.mjs), measured through the
// real path: ops_submit_report, then the worker runs the agents exactly as in the hosted demo. Field
// reports go through a real dispatch and ops_field_update; environmental risk through
// env_record_observation and NIRIKSHA.
//
// Under-triage (a result below the case's floor) is the dangerous error. Today's rules miss some
// floors: those cases are listed in tests/fixtures/tatpar-baseline.json, and the test fails if any
// OTHER case falls below its floor. It is a ratchet: a change may remove cases from the baseline,
// never add one. Everything else (over-triage, exact agreement) is measured and printed.
//
// Set ABHEDYA_TATPAR_OUT=<file> to also write the results as JSON.
// Set ABHEDYA_TATPAR_WRITE_BASELINE=1 to rewrite the baseline from this run (only when a change has
// removed cases from it, and the diff is reviewed).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { CASES } from './fixtures/tatpar-cases.mjs'

const BASELINE_FILE = new URL('./fixtures/tatpar-baseline.json', import.meta.url)
const LEVELS = ['low', 'medium', 'high', 'critical']
const rank = (level) => LEVELS.indexOf(level)
const KM_PER_DEGREE = (2 * Math.PI * 6371) / 360

let t, admin, responder
before(async () => {
  t = await createTestDb()
  // The automatic cap, as in NIRIKSHA's accuracy test, so TATPAR's own assessments run. Dispatch still
  // needs a person; the field cases dispatch as an administrator.
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  admin = await t.createUser({ role: 'admin', displayName: 'Accuracy Admin' })
  responder = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
})
after(async () => t?.db.close())

const agentDb = {
  async rpc(name, args) {
    const converted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, Array.isArray(v) ? `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}` : v]))
    const { data, error } = await t.rpc(null, name, converted, 'service_role')
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  },
}
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'tatpar-accuracy', log: () => {} })
async function ok(userId, name, args) {
  const { data, error } = await t.rpc(userId, name, args)
  assert.equal(error, null, `${name}: ${error?.message}`)
  assert.notEqual(data?.ok, false, `${name}: ${JSON.stringify(data)}`)
  return data
}

let n = 0
/** Submits one report through ops_submit_report; the worker is run by the caller. */
async function submit(r, { lat, lon, locality }) {
  const owner = await t.createUser({ displayName: `Reporter ${n}` })
  const imp = r.imp ?? {}
  const reportedImpacts = { peopleTrapped: imp.trapped, reportedInjuries: imp.injured, vulnerablePeople: imp.vulnerable, peopleAffected: imp.affected }
  const gps = r.gps !== false
  const { data, error } = await t.rpc(owner, 'ops_submit_report', { p_idempotency_key: `tatpar-accuracy-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: r.type ?? 'incident', category: r.c ?? 'flooding', urgency: r.u, assistanceNeeds: r.n ?? [],
    summary: r.s, details: r.d ?? null, reportedImpacts,
    location: { label: locality, locality, taluk: 'Test', district: 'Udupi', latitude: gps ? lat : null, longitude: gps ? lon : null },
    reporter: { name: 'Reporter', phone: '+919800000079', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  assert.equal(data.ok, true, JSON.stringify(data))
  return data.reportId
}

/** An observed river reading that NIRIKSHA scores at the given level (packages/environment). */
async function recordRisk(level, lat, lon, i) {
  const rain = level === 'severe' ? 100 : 25 // with the river at its danger level: 80 (severe) or 50 (high)
  const { error } = await t.rpc(null, 'env_record_observation', { p_observation: {
    kind: 'observed', source: 'River gauge (test)', sourceId: 'test-gauge', district: 'Udupi', latitude: lat, longitude: lon,
    sourceTime: new Date(Date.now() - 10 * 60000).toISOString(), confidence: 0.9, dedupeKey: `tatpar-accuracy-risk-${i}`,
    metrics: { place: `Gauge ${i}`, precipitation_24h_mm: rain, river_level_m: 9.2, river_danger_level_m: 9.0 },
    attribution: 'Test data' } }, 'service_role')
  assert.equal(error, null, error?.message)
  await worker()
  const [risk] = await t.query(`select level from public.niriksha_risk_assessments order by assessed_at desc limit 1`)
  assert.equal(risk?.level, level, `the test risk is recorded at ${level}`)
}

/** Dispatches a team to the report, as a person, and records the responder's field status. */
async function fieldReport(reportId, field, i) {
  const [{ status }] = await t.query('select verification_status::text as status from public.sanket_reports where id = $1', [reportId])
  if (status !== 'verified') {
    await t.moveReportToReview(admin, reportId).catch(() => {})
    await t.verifyReport(admin, reportId)
  }
  const unit = await t.createUnit()
  const d = await ok(admin, 'ops_dispatch', { p_idempotency_key: `tatpar-accuracy-dispatch-${i}`, p_incident_id: reportId, p_unit_id: unit, p_priority: 'medium', p_mission_brief: 'Check the location', p_dataset_mode: 'live_demo' })
  await ok(responder, 'companion_claim_incident', { p_idempotency_key: `tatpar-accuracy-claim-${i}`, p_report_id: reportId, p_dataset_mode: 'live_demo' })
  await ok(responder, 'ops_field_update', {
    p_idempotency_key: `tatpar-accuracy-field-${i}`, p_incident_id: reportId, p_expected_order_id: d.order.id, p_status: field.status, p_note: field.note ?? null,
    p_rescued_count: null, p_supplies: null, p_expected_supplies_version: null, p_dataset_mode: 'live_demo' })
  await worker()
}

const latest = async (id) => (await t.query(
  `select suggested_priority as priority, score, confidence, algorithm_version, factors from public.medha_incident_analysis where report_id = $1 order by assessed_at desc limit 1`, [id]))[0]

function verdict(c, got) {
  if (!got) return 'NOT ASSESSED'
  if (rank(got) < rank(c.floor)) return c.life ? 'UNDER-TRIAGE (life at risk)' : 'UNDER-TRIAGE'
  if (rank(got) > rank(c.expected)) return 'over-triage'
  if (got === c.expected) return 'correct'
  return 'acceptable, below expected'
}

test('TATPAR triage accuracy on labelled reports', async () => {
  const rows = []
  for (const [i, c] of CASES.entries()) {
    // Cases are about 28 km apart on a grid east of Udupi, so they never match each other.
    const lat = 11 + i * 0.25, lon = 76.2
    const locality = `Grama ${c.id}`
    if (c.risk) await recordRisk(c.risk, lat, lon, c.id)
    for (const [j, l] of (c.linked ?? []).entries()) {
      await submit(l, { lat: lat + (j + 1) * 0.02 / KM_PER_DEGREE, lon, locality })
      await worker()
    }
    const id = await submit(c, { lat, lon, locality })
    if (c.h) await t.query(`update public.sanket_reports set created_at = now() - make_interval(hours => $2) where id = $1`, [id, c.h])
    await worker()
    if (c.field) await fieldReport(id, c.field, c.id)
    const a = await latest(id)
    const factors = (Array.isArray(a?.factors) ? a.factors : a?.factors?.factors ?? []).filter((f) => f.points !== 0).map((f) => `${f.key} ${f.points > 0 ? '+' : ''}${f.points}`)
    rows.push({ id: c.id, group: c.g, urgency: c.u, expected: c.expected, floor: c.floor, life: c.life, got: a?.priority ?? null,
      score: a?.score ?? null, confidence: a ? Number(a.confidence) : null, version: a?.algorithm_version ?? null,
      verdict: verdict(c, a?.priority), factors, note: c.note })
  }

  const under = rows.filter((r) => r.verdict.startsWith('UNDER'))
  const matrix = Object.fromEntries(LEVELS.map((e) => [e, Object.fromEntries(LEVELS.map((g) => [g, rows.filter((r) => r.expected === e && r.got === g).length]))]))
  const groups = [...new Set(rows.map((r) => r.group))].map((g) => {
    const rs = rows.filter((r) => r.group === g)
    return { group: g, cases: rs.length, correct: rs.filter((r) => r.verdict === 'correct').length, under: rs.filter((r) => r.verdict.startsWith('UNDER')).length, over: rs.filter((r) => r.verdict === 'over-triage').length }
  })
  const summary = {
    cases: rows.length,
    notAssessed: rows.filter((r) => r.got === null).length,
    correct: rows.filter((r) => r.verdict === 'correct').length,
    acceptableBelowExpected: rows.filter((r) => r.verdict === 'acceptable, below expected').length,
    underTriage: under.length,
    underTriageLifeAtRisk: under.filter((r) => r.life).length,
    overTriage: rows.filter((r) => r.verdict === 'over-triage').length,
    equalsReporterUrgency: rows.filter((r) => r.got === r.urgency).length,
    expectedEqualsReporterUrgency: rows.filter((r) => r.expected === r.urgency).length,
    algorithm: [...new Set(rows.map((r) => r.version))].join(', '),
    matrix, groups,
  }
  console.log(rows.map((r) => `${String(r.id).padStart(2)} ${r.group.padEnd(20)} reporter ${r.urgency.padEnd(8)} expected ${r.expected.padEnd(8)} got ${String(r.got).padEnd(8)} score ${String(r.score).padStart(2)} ${r.verdict.padEnd(28)} ${r.note}`).join('\n'))
  console.log('expected (rows) vs TATPAR (columns):\n' + ['          ' + LEVELS.map((l) => l.padStart(9)).join(''), ...LEVELS.map((e) => e.padEnd(10) + LEVELS.map((g) => String(matrix[e][g]).padStart(9)).join(''))].join('\n'))
  console.log(JSON.stringify({ ...summary, matrix: undefined }, null, 2))
  if (process.env.ABHEDYA_TATPAR_OUT) writeFileSync(process.env.ABHEDYA_TATPAR_OUT, JSON.stringify({ summary, rows }, null, 2))

  assert.equal(summary.notAssessed, 0, 'every case was assessed by TATPAR')
  const underIds = under.map((r) => r.id).sort((a, b) => a - b)
  if (process.env.ABHEDYA_TATPAR_WRITE_BASELINE) {
    writeFileSync(BASELINE_FILE, JSON.stringify({
      note: 'Cases TATPAR under-triages today (below their floor). The accuracy test fails if any other case does. Remove ids as rules improve; never add one.',
      algorithm: summary.algorithm, underTriage: underIds }, null, 2) + '\n')
  }
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
  const newlyUnder = underIds.filter((id) => !baseline.underTriage.includes(id))
  assert.deepEqual(newlyUnder, [], `cases newly under-triaged (not in the baseline): ${newlyUnder.join(', ')}`)
  const fixed = baseline.underTriage.filter((id) => !underIds.includes(id))
  if (fixed.length) console.log(`No longer under-triaged, remove from the baseline: ${fixed.join(', ')}`)
})

// Shared harness for the TATPAR accuracy tests (tatpar-accuracy and tatpar-holdout): each labelled case
// goes through the real path, ops_submit_report, then the worker runs the agents exactly as in the
// hosted demo. Field reports go through a real dispatch and ops_field_update; environmental risk
// through env_record_observation and NIRIKSHA. Under-triage outside the baseline file fails.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { runUntilIdle } from '../../worker/runtime.ts'
import { templateComposer } from '../../worker/composer.ts'

const LEVELS = ['low', 'medium', 'high', 'critical']
const rank = (level) => LEVELS.indexOf(level)
const KM_PER_DEGREE = (2 * Math.PI * 6371) / 360

let t, admin, responder
/** Creates the users and sets the automatic cap. Call once per test database before runAccuracy. */
export async function setupAccuracy(t_) {
  t = t_
  // The automatic cap, as in NIRIKSHA's accuracy test, so TATPAR's own assessments run. Dispatch still
  // needs a person; the field cases dispatch as an administrator.
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  admin = await t.createUser({ role: 'admin', displayName: 'Accuracy Admin' })
  responder = await t.createUser({ role: 'helper', displayName: 'Responder Kiran' })
}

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

/** A river and rain reading that NIRIKSHA scores at the given level (packages/environment).
 *  risk: 'severe' | 'high', or { level, km, ageH, kind } (see tests/fixtures/tatpar-holdout.mjs). */
async function recordRisk(risk, lat, lon, i) {
  const { level, km = 0, ageH = 0, kind = 'observed' } = typeof risk === 'string' ? { level: risk } : risk
  // Observed: river at its danger level (+40) with 100 mm rain (+40) is severe, with 25 mm (+10) high.
  // A model estimate is capped at moderate whatever the rain.
  const rain = level === 'severe' || kind === 'model_estimate' ? 100 : 25
  const metrics = kind === 'observed'
    ? { place: `Gauge ${i}`, precipitation_24h_mm: rain, river_level_m: 9.2, river_danger_level_m: 9.0 }
    : { place: `Grid point ${i}`, precipitation_24h_mm: rain }
  const { data: obsId, error } = await t.rpc(null, 'env_record_observation', { p_observation: {
    kind, source: kind === 'observed' ? 'River gauge (test)' : 'Rain model (test)', sourceId: `test-${kind}`, district: 'Udupi',
    latitude: lat + km / KM_PER_DEGREE, longitude: lon,
    sourceTime: new Date(Date.now() - 10 * 60000).toISOString(), confidence: 0.9, dedupeKey: `tatpar-accuracy-risk-${i}`,
    metrics, attribution: 'Test data' } }, 'service_role')
  assert.equal(error, null, error?.message)
  await worker()
  const [risk_] = await t.query(`select ra.level, ra.id from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
    where o.dedupe_key = $1 order by ra.assessed_at desc limit 1`, [`tatpar-accuracy-risk-${i}`])
  assert.equal(risk_?.level, level, `the test risk is recorded at ${level}`)
  if (ageH) {
    await t.query(`update public.niriksha_risk_assessments set assessed_at = now() - make_interval(hours => $2) where id = $1`, [risk_.id, ageH])
    await t.query(`update public.niriksha_observations set observed_at = now() - make_interval(hours => $2) where dedupe_key = $1`, [`tatpar-accuracy-risk-${i}`, ageH])
  }
  void obsId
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

export async function runAccuracy(t_, cases, baselineFile, outFile) {
  t = t_
  const rows = []
  for (const [i, c] of cases.entries()) {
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
  if (outFile) writeFileSync(outFile, JSON.stringify({ summary, rows }, null, 2))

  assert.equal(summary.notAssessed, 0, 'every case was assessed by TATPAR')
  const underIds = under.map((r) => r.id).sort((a, b) => a - b)
  if (process.env.ABHEDYA_TATPAR_WRITE_BASELINE) {
    writeFileSync(baselineFile, JSON.stringify({
      note: 'Cases TATPAR under-triages today (below their floor). The accuracy test fails if any other case does. Remove ids as rules improve; never add one.',
      algorithm: summary.algorithm, underTriage: underIds }, null, 2) + '\n')
  }
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
  const newlyUnder = underIds.filter((id) => !baseline.underTriage.includes(id))
  assert.deepEqual(newlyUnder, [], `cases newly under-triaged (not in the baseline): ${newlyUnder.join(', ')}`)
  const fixed = baseline.underTriage.filter((id) => !underIds.includes(id))
  if (fixed.length) console.log(`No longer under-triaged, remove from the baseline: ${fixed.join(', ')}`)
  return summary
}

// NIRIKSHA accuracy on labelled report pairs (tests/fixtures/niriksha-pairs.mjs), measured through
// the real path: ops_submit_report, then the worker runs the agents exactly as in the hosted demo.
//
// Two rules must always hold, and are asserted:
//   1. A different emergency, or a contradicting report, is never joined automatically.
//   2. Every contradiction reaches a person.
// Everything else (how many duplicates join on their own, how many go to a person) is measured and
// printed. Set ABHEDYA_ACCURACY_OUT=<file> to also write the results as JSON.
// Set ABHEDYA_ACCURACY_THRESHOLDS='{"link_max_km":1.5}' to measure a proposed threshold change
// (niriksha_threshold_proposal) before an administrator applies it: the two rules still hold.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'
import { PAIRS } from './fixtures/niriksha-pairs.mjs'

const KM_PER_DEGREE = (2 * Math.PI * 6371) / 360
let t
before(async () => {
  t = await createTestDb()
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  if (process.env.ABHEDYA_ACCURACY_THRESHOLDS) {
    const change = JSON.parse(process.env.ABHEDYA_ACCURACY_THRESHOLDS)
    await t.query(`update public.execution_policies set guards = coalesce(guards, '{}'::jsonb) || $1::jsonb where action_type = 'niriksha.consolidate_report'`, [JSON.stringify(change)])
    console.log('Thresholds for this run:', JSON.stringify((await t.query('select public.niriksha_thresholds() as th'))[0].th))
  }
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'accuracy-worker', log: () => {} })

let n = 0
async function submit(r, { lat, lon = 75, locality }) {
  const owner = await t.createUser({ displayName: `Reporter ${n}` })
  const gps = r.gps !== false
  // acc: the phone's GPS accuracy in metres; only a device fix carries one.
  const device = gps && r.acc !== undefined ? { source: 'device', accuracyM: r.acc } : {}
  const { data, error } = await t.rpc(owner, 'ops_submit_report', { p_idempotency_key: `accuracy-${String(++n).padStart(6, '0')}`, p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: r.c ?? 'flooding', urgency: r.u ?? 'high', assistanceNeeds: r.n ?? ['rescue'],
    summary: r.s, details: r.d, reportedImpacts: r.t === undefined ? undefined : { peopleTrapped: r.t },
    location: { label: r.label ?? locality, locality, taluk: 'Udupi', district: 'Udupi', latitude: gps ? lat : null, longitude: gps ? lon : null, ...device },
    reporter: { name: 'Reporter', phone: '+919800000079', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  await worker()
  return data.reportId
}
const incidentOf = async (id) => (await t.query(`select incident_id from public.niriksha_incident_reports where report_id = $1 and ended_at is null`, [id]))[0]?.incident_id

/** joined | review (a person compares) | flagged (shown as possibly related) | separate */
async function outcome(a, b) {
  const target = await incidentOf(a)
  if ((await incidentOf(b)) === target) return { result: 'joined', reasons: [] }
  const [c] = await t.query(`select band, reasons from public.niriksha_match_candidates where report_id = $1 and incident_id = $2`, [b, target])
  if (!c) return { result: 'separate', reasons: [] }
  return { result: c.band === 'review' ? 'review' : 'flagged', reasons: c.reasons ?? [] }
}

const VERDICT = {
  same: { joined: 'correct, joined automatically', review: 'correct, sent to a person', flagged: 'correct, sent to a person', separate: 'MISSED duplicate' },
  different: { separate: 'correct, kept separate', review: 'extra check by a person', flagged: 'extra check by a person', joined: 'WRONG JOIN' },
  conflict: { review: 'correct, contradiction sent to a person', flagged: 'MISSED contradiction', separate: 'MISSED contradiction', joined: 'WRONG JOIN' },
}

test('NIRIKSHA accuracy on labelled report pairs', async () => {
  const rows = []
  for (const [i, p] of PAIRS.entries()) {
    // Pairs are about 28 km apart on a grid at longitude 75, so they never match each other.
    // A pair with geo uses real Udupi coordinates (OpenStreetMap rivers and places apply there).
    const lat = 11 + i * 0.25
    const place = p.aloc ?? `Grama ${i + 1}`
    const [aLat, aLon] = p.geo?.a ?? [lat, 75]
    const [bLat, bLon] = p.geo?.b ?? [aLat + (p.km ?? 0) / KM_PER_DEGREE, aLon]
    const a = await submit({ c: 'flooding', ...p.a }, { lat: aLat, lon: aLon, locality: place })
    if (p.h) await t.query(`update public.sanket_reports set created_at = now() - make_interval(hours => $2) where id = $1`, [a, p.h])
    const b = await submit({ c: 'flooding', ...p.b }, { lat: bLat, lon: bLon, locality: p.b.loc ?? place })
    const { result, reasons } = await outcome(a, b)
    rows.push({ pair: i + 1, truth: p.k, note: p.note, result, verdict: VERDICT[p.k][result],
      contradictionShown: reasons.some((r) => String(r).startsWith('conflicting details')) })
  }

  const count = (f) => rows.filter(f).length
  const by = (k) => rows.filter((r) => r.truth === k)
  const summary = {
    pairs: rows.length,
    same: { total: by('same').length, joinedAutomatically: count((r) => r.truth === 'same' && r.result === 'joined'),
      sentToPerson: count((r) => r.truth === 'same' && ['review', 'flagged'].includes(r.result)), missed: count((r) => r.truth === 'same' && r.result === 'separate') },
    different: { total: by('different').length, keptSeparate: count((r) => r.truth === 'different' && r.result === 'separate'),
      extraChecks: count((r) => r.truth === 'different' && ['review', 'flagged'].includes(r.result)), 
      questionsAsked: count((r) => r.truth === 'different' && r.result === 'review'), shownOnly: count((r) => r.truth === 'different' && r.result === 'flagged'), wrongJoins: count((r) => r.truth === 'different' && r.result === 'joined') },
    conflict: { total: by('conflict').length, sentToPerson: count((r) => r.truth === 'conflict' && r.result === 'review'),
      wrongJoins: count((r) => r.truth === 'conflict' && r.result === 'joined'), missed: count((r) => r.truth === 'conflict' && ['separate', 'flagged'].includes(r.result)) },
  }
  console.log(rows.map((r) => `${String(r.pair).padStart(2)} ${r.truth.padEnd(9)} ${r.result.padEnd(8)} ${r.verdict.padEnd(40)} ${r.note}`).join('\n'))
  console.log(JSON.stringify(summary, null, 2))
  if (process.env.ABHEDYA_ACCURACY_OUT) writeFileSync(process.env.ABHEDYA_ACCURACY_OUT, JSON.stringify({ summary, rows }, null, 2))

  assert.equal(summary.different.wrongJoins + summary.conflict.wrongJoins, 0, 'a different emergency or a contradiction was joined automatically')
  assert.equal(summary.conflict.missed, 0, 'a contradiction did not reach a person')
  assert.ok(rows.filter((r) => r.truth === 'conflict').every((r) => r.contradictionShown), 'every contradiction review states the conflicting details')
})

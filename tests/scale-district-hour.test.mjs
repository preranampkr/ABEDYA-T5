// A busy district hour, through the real path (ops_submit_report, the worker, ops_decide_action):
// 120 citizen reports about 30 separate emergencies arrive interleaved, and the worker runs in
// batches, as the hosted cron does. Neighbouring emergencies are 0.8 to 1.6 km apart, inside the
// distance where NIRIKSHA starts comparing. Only 8 rescue teams exist for 30 emergencies.
//
// Asserted: every report is processed; no incident mixes two emergencies; no task fails; no team
// is ever given two active orders, even when a person approves every proposal; and every
// emergency without a team is visibly waiting or escalated, never silently dropped.
// Also asserted: the officer gets at most one match review per two reports.
// Measured and printed: time per report, how many duplicates joined on their own.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { runUntilIdle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

const EMERGENCIES = 30
const PER_EMERGENCY = 4
const TEAMS = 8
const NAMES = ['Ganapathi', 'Kamath', 'Shetty', 'Bhandary', 'Hegde', 'Poojary', 'Nayak', 'Acharya', 'Kini', 'Pai',
  'Rao', 'Bhat', 'Salian', 'Amin', 'Kotian', 'Suvarna', 'Karkera', 'Mendon', 'Kunder', 'Puthran',
  'Shenoy', 'Prabhu', 'Mallya', 'Baliga', 'Upadhya', 'Tantri', 'Holla', 'Aithal', 'Kedilaya', 'Adiga']
const PLACES = ['temple tank', 'primary school', 'rice mill', 'fish market', 'bus stand', 'church hall', 'cashew factory',
  'post office', 'mosque road', 'health centre']

let t
let officer
before(async () => {
  t = await createTestDb()
  officer = await t.createUser({ role: 'admin', displayName: 'Duty Officer' })
  await t.query(`update public.autonomy_controls set global_mode_cap = 'automatic'`)
  await t.query(`update public.sena_response_units set status = 'rest'`)
  for (let i = 0; i < TEAMS; i++) {
    const id = `T-SCALE-${i + 1}`
    await t.createUnit({ id, name: `Rescue ${i + 1}` })
    await t.query(`update public.sena_response_units set capabilities = '{water_rescue,evacuation}', status = 'available',
      current_location = jsonb_build_object('latitude', $2::numeric, 'longitude', 74.75) where id = $1`, [id, 13.3 + i * 0.02])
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
const worker = () => runUntilIdle({ db: agentDb, composer: templateComposer, worker: 'scale-worker', log: () => {} })
let n = 0
const key = (label) => `scale-${label}-${String(++n).padStart(6, '0')}`

/** Emergency e, report v: same place words and head count inside an emergency, distinct between them. */
function report(e, v) {
  const name = NAMES[e]
  const place = PLACES[e % PLACES.length]
  const trapped = 2 + (e % 5)
  const where = `${name} ${place}`
  const texts = [
    [`Family of ${trapped} trapped on the roof near the ${where}`, `Water rising fast beside the ${where}, ${name} house with the green gate.`],
    [`People stuck on a roof at the ${where}, water rising`, `${trapped} people on the roof of the ${name} house next to the ${place}.`],
    [`${where} flooded, ${trapped} people waiting on the roof`, `Near the ${place}, the ${name} family cannot get down.`],
    [`Need a boat at the ${where}`, `${trapped} people on the ${name} roof by the ${place}, water at the windows.`],
  ][v]
  // A 3 x 10 grid: rows 0.8 km apart, columns 1.6 km apart; reports of one emergency within 150 m.
  const lat = 13.30 + Math.floor(e / 10) * 0.0072 + v * 0.0003
  const lng = 74.70 + (e % 10) * 0.0148 + v * 0.0003
  return { summary: texts[0], details: texts[1], trapped, lat, lng, locality: `Ward ${e + 1}` }
}

async function submit(e, v) {
  const owner = await t.createUser({ displayName: `Reporter ${e}-${v}` })
  const r = report(e, v)
  const { data, error } = await t.rpc(owner, 'ops_submit_report', { p_idempotency_key: key('report'), p_simulation_run_id: null, p_report: {
    reportType: 'incident', category: 'flooding', urgency: e % 3 === 0 ? 'critical' : 'high', assistanceNeeds: ['rescue'],
    summary: r.summary, details: r.details, reportedImpacts: { peopleTrapped: r.trapped },
    location: { label: r.locality, locality: r.locality, taluk: 'Udupi', district: 'Udupi', latitude: r.lat, longitude: r.lng },
    reporter: { name: 'Reporter', phone: '+919800000090', contactPreference: 'phone' } } })
  assert.equal(error, null, error?.message)
  return data.reportId
}

const decide = async (id, decision) => {
  const { data, error } = await t.rpc(officer, 'ops_decide_action', { p_idempotency_key: key('decide'), p_action_id: id, p_decision: decision,
    p_reason: 'Checked by the duty officer', p_dataset_mode: 'live_demo', p_args_patch: null })
  assert.equal(error, null, error?.message)
  return data
}
const waiting = (type) => t.query(`select id, target_id, args from public.agent_actions where action_type = $1 and status = 'awaiting_approval' order by created_at, id`, [type])
const doubleBooked = () => t.query(`select unit_id, count(*)::int n from public.sena_dispatch_orders
  where status not in ('resolved', 'reassigned') group by unit_id having count(*) > 1`)

test('a busy district hour: 120 interleaved reports, 30 emergencies, 8 teams', async () => {
  const emergencyOf = new Map()
  const started = performance.now()
  let batch = 0
  // Interleaved arrival: report v of every emergency, then report v + 1 of every emergency.
  for (let v = 0; v < PER_EMERGENCY; v++) {
    for (let e = 0; e < EMERGENCIES; e++) {
      emergencyOf.set(await submit(e, v), e)
      if (++batch % 10 === 0) await worker()
    }
  }
  await worker()
  const consolidateMs = performance.now() - started

  const memberships = await t.query(`select report_id, incident_id from public.niriksha_incident_reports where ended_at is null`)
  assert.equal(memberships.length, EMERGENCIES * PER_EMERGENCY, 'every report is in exactly one incident')
  const emergenciesIn = new Map()
  for (const m of memberships) {
    const set = emergenciesIn.get(m.incident_id) ?? new Set()
    set.add(emergencyOf.get(m.report_id))
    emergenciesIn.set(m.incident_id, set)
  }
  const mixed = [...emergenciesIn].filter(([, s]) => s.size > 1)
  assert.deepEqual(mixed, [], 'no incident mixes two emergencies')
  const incidents = emergenciesIn.size
  const [{ pending, related }] = await t.query(`select count(*) filter (where band = 'review')::int pending,
    count(*) filter (where band = 'possibly_related')::int related from public.niriksha_match_candidates where decision = 'pending'`)
  assert.ok(pending <= EMERGENCIES * PER_EMERGENCY / 2, `the officer is not buried in reviews (${pending})`)
  const [{ failed }] = await t.query(`select count(*)::int failed from public.agent_tasks where status in ('failed', 'dead')`)
  assert.equal(failed, 0, 'no agent task failed')

  // The officer approves every verification and then every team proposal, in the order offered.
  const decideStarted = performance.now()
  for (const v of await waiting('tatpar.verify_incident')) assert.equal((await decide(v.id, 'approve')).ok, true)
  await worker()
  let approved = 0
  let refused = 0
  for (let round = 0; round < 6; round++) {
    const proposals = await waiting('raksha.dispatch_unit')
    if (proposals.length === 0) break
    for (const p of proposals) {
      const r = await decide(p.id, 'approve')
      if (r.ok) approved++
      else refused++
      assert.deepEqual(await doubleBooked(), [], 'no team ever holds two active orders')
    }
    await worker()
  }
  const decideMs = performance.now() - decideStarted
  const [{ orders }] = await t.query(`select count(*)::int orders from public.sena_dispatch_orders where status not in ('resolved', 'reassigned')`)
  assert.ok(orders <= TEAMS, 'never more active orders than teams')
  assert.equal(orders, TEAMS, 'every team is put to work')

  // Every verified emergency without a team is visible: a proposal waiting, or escalated to a person.
  const unserved = await t.query(`
    select distinct m.incident_id from public.niriksha_incident_reports m
    where m.ended_at is null and not exists (
      select 1 from public.niriksha_incident_reports m2 join public.sena_dispatch_orders o on o.incident_id = m2.report_id
      where m2.incident_id = m.incident_id and m2.ended_at is null and o.status not in ('resolved', 'reassigned'))`)
  const visible = await t.query(`
    select distinct m.incident_id from public.agent_actions a
    join public.niriksha_incident_reports m on m.report_id = a.target_id and m.ended_at is null
    where a.status in ('awaiting_approval', 'escalated') and a.action_type like 'raksha.%'`)
  const visibleSet = new Set(visible.map((r) => r.incident_id))
  const silent = unserved.filter((u) => !visibleSet.has(u.incident_id))
  assert.deepEqual(silent, [], 'no emergency without a team is silently dropped')
  const [{ failedAfter }] = await t.query(`select count(*)::int "failedAfter" from public.agent_tasks where status in ('failed', 'dead')`)
  assert.equal(failedAfter, 0)

  const result = {
    reports: EMERGENCIES * PER_EMERGENCY, emergencies: EMERGENCIES, incidents, wrongMerges: mixed.length,
    duplicatesJoinedAutomatically: EMERGENCIES * PER_EMERGENCY - incidents, matchReviewsForAPerson: pending, shownAsPossiblyRelated: related,
    teams: TEAMS, activeOrders: orders, dispatchApprovals: approved, refusedAtFinalCheck: refused,
    unservedEmergenciesVisible: unserved.length, failedTasks: failed,
    msPerReport: Math.round(consolidateMs / (EMERGENCIES * PER_EMERGENCY)), decisionPhaseMs: Math.round(decideMs),
  }
  console.log(`\nDistrict hour: ${JSON.stringify(result, null, 1)}`)
  if (process.env.ABHEDYA_SCALE_OUT) writeFileSync(process.env.ABHEDYA_SCALE_OUT, JSON.stringify(result, null, 2))
})

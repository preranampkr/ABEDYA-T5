// Race & dedup check: fires concurrent duplicate reports, dispatches and field
// updates at the real API and records each HTTP outcome. Everything happens in a
// dedicated simulation run that is ended afterwards; nothing touches live data.
// Pure: the caller supplies the transport (fetch in the browser, handlers in tests).

export interface RaceResponse {
  status: number
  body: Record<string, unknown>
  headers: Record<string, string | undefined>
}
export type RaceTransport = (path: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => Promise<RaceResponse>

export interface RaceAttempt {
  label: string
  status: number
  code: string | null
  replayed: boolean | null
  ref: string | null
  ms: number
}

export interface RaceStep {
  id: string
  title: string
  expectation: string
  attempts: RaceAttempt[]
  verdict: 'pass' | 'fail'
  finding: string
}

export interface RaceReport {
  runId: string | null
  startedAt: string
  finishedAt: string
  steps: RaceStep[]
  passed: boolean
  error: string | null
}

const SUPPLY_COUNTS = [12, 9, 7, 5, 3, 1]

function refOf(body: Record<string, unknown>): string | null {
  const order = body.order as { id?: string } | undefined
  if (typeof body.reportId === 'string') return body.reportId
  if (order?.id) return order.id
  if (typeof body.fieldReportId === 'number') return `field #${body.fieldReportId}`
  return null
}

async function fire(send: RaceTransport, label: string, path: string, key: string | null, payload: Record<string, unknown>): Promise<RaceAttempt> {
  const started = performance.now()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers['Idempotency-Key'] = key
  const res = await send(path, { method: 'POST', headers, body: JSON.stringify(payload) })
  const replayHeader = res.headers['idempotent-replayed']
  return {
    label,
    status: res.status,
    code: typeof res.body.code === 'string' ? res.body.code : null,
    replayed: replayHeader === 'true' ? true : replayHeader === 'false' ? false : typeof res.body.replayed === 'boolean' ? res.body.replayed : null,
    ref: refOf(res.body),
    ms: Math.round(performance.now() - started),
  }
}

const count = (attempts: RaceAttempt[], test: (a: RaceAttempt) => boolean) => attempts.filter(test).length
const describe = (attempts: RaceAttempt[]) => {
  const tally = new Map<string, number>()
  for (const a of attempts) {
    const key = `${a.status}${a.code ? ` ${a.code}` : ''}${a.replayed ? ' (replayed)' : ''}`
    tally.set(key, (tally.get(key) ?? 0) + 1)
  }
  return [...tally].map(([k, n]) => `${n}× ${k}`).join(', ')
}

function step(id: string, title: string, expectation: string, attempts: RaceAttempt[], pass: boolean, extra = ''): RaceStep {
  return { id, title, expectation, attempts, verdict: pass ? 'pass' : 'fail', finding: `${describe(attempts)}${extra ? `. ${extra}` : ''}` }
}

export async function runRaceCheck(send: RaceTransport, options: { concurrency?: number; newKey?: () => string } = {}): Promise<RaceReport> {
  const n = Math.max(3, Math.min(options.concurrency ?? 8, 20))
  const newKey = options.newKey ?? (() => `race-${crypto.randomUUID()}`)
  const startedAt = new Date().toISOString()
  const steps: RaceStep[] = []
  let runId: string | null = null
  let error: string | null = null

  try {
    const setup = await send('/api/companion', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'race_setup' }) })
    if (setup.status !== 201) throw new Error(`Setup refused: HTTP ${setup.status} ${String(setup.body.code ?? setup.body.error ?? '')}`)
    runId = setup.body.runId as string
    const [stormIncident, raceIncident] = setup.body.incidents as string[]
    const [unitA, unitB, unitC] = setup.body.units as string[]
    const location = setup.body.location as Record<string, unknown>
    const report = { reportType: 'sos', category: 'flooding', urgency: 'high', location, assistanceNeeds: ['rescue'], summary: 'Race check duplicate report', details: 'Concurrent duplicate submission.' }

    // 1. The same report sent N times at once with one key: one report, N-1 replays.
    const reportKey = newKey()
    const dup = await Promise.all(Array.from({ length: n }, (_, i) =>
      fire(send, `submit #${i + 1}`, '/api/companion', reportKey, { action: 'report', simulationRunId: runId, report })))
    const dupIds = new Set(dup.filter((a) => a.ref).map((a) => a.ref))
    steps.push(step('report-retry-storm', `${n} identical report submissions, one Idempotency-Key`,
      'Exactly one 201; every other response 200 with Idempotent-Replayed: true and the same report id',
      dup, count(dup, (a) => a.status === 201) === 1 && count(dup, (a) => a.status === 200 && a.replayed === true) === n - 1 && dupIds.size === 1,
      `${dupIds.size} distinct report id(s) stored`))

    // 2. The same key with a different payload: refused by the payload hash.
    const reused = await fire(send, 'same key, urgency changed', '/api/companion', reportKey, { action: 'report', simulationRunId: runId, report: { ...report, urgency: 'critical' } })
    steps.push(step('report-key-reuse', 'Same Idempotency-Key, different payload',
      '409 idempotency_key_reused', [reused], reused.status === 409 && reused.code === 'idempotency_key_reused'))

    // 3. Near-duplicate reports with their own keys are separate submissions.
    const near = await Promise.all(['Water at the temple steps', 'Water at the temple steps, two families', 'Temple steps flooded'].map((summary, i) =>
      fire(send, `near-duplicate #${i + 1}`, '/api/companion', newKey(), { action: 'report', simulationRunId: runId, report: { ...report, summary } })))
    steps.push(step('report-near-duplicates', 'Three near-duplicate reports, separate keys',
      'Three 201s with distinct ids. Grouping them into one incident is NIRIKSHA\'s job when a worker runs; this check does not start the worker',
      near, count(near, (a) => a.status === 201) === 3 && new Set(near.map((a) => a.ref)).size === 3))

    // 4. One dispatch retried N times at once: one order, N-1 replays.
    const dispatchKey = newKey()
    const storm = await Promise.all(Array.from({ length: n }, (_, i) =>
      fire(send, `dispatch retry #${i + 1}`, '/api/sena', dispatchKey, { action: 'dispatch', incidentId: stormIncident, unitId: unitA, priority: 'high', missionBrief: 'Race check', datasetMode: 'replay' })))
    const stormOrders = new Set(storm.filter((a) => a.ref).map((a) => a.ref))
    steps.push(step('dispatch-retry-storm', `${n} retries of one dispatch, one Idempotency-Key`,
      'Exactly one 201; the rest 200 replayed with the same order id',
      storm, count(storm, (a) => a.status === 201) === 1 && count(storm, (a) => a.status === 200 && a.replayed === true) === n - 1 && stormOrders.size === 1,
      `${stormOrders.size} order(s) created`))
    const orderId = [...stormOrders][0] ?? null

    // 5. N operators dispatch different units to one incident at once: exactly one wins.
    const race = await Promise.all(Array.from({ length: n }, (_, i) =>
      fire(send, `operator ${i + 1} → ${i % 2 ? 'unit C' : 'unit B'}`, '/api/sena', newKey(), { action: 'dispatch', incidentId: raceIncident, unitId: i % 2 ? unitC : unitB, priority: 'high', missionBrief: 'Race check', datasetMode: 'replay' })))
    steps.push(step('dispatch-double-assign', `${n} competing dispatches, different keys and units`,
      'Exactly one 201; every other 409 incident_already_dispatched or unit_unavailable (row locks + one-active-order indexes)',
      race, count(race, (a) => a.status === 201) === 1
        && count(race, (a) => a.status === 409 && (a.code === 'incident_already_dispatched' || a.code === 'unit_unavailable')) === n - 1))

    // 6. Field supplies under one version lease: one writer wins.
    const supplies = await Promise.all(SUPPLY_COUNTS.slice(0, Math.min(n, SUPPLY_COUNTS.length)).map((jackets, i) =>
      fire(send, `helper ${i + 1}: ${jackets} life jackets`, '/api/companion', newKey(), {
        action: 'field_update', incidentId: stormIncident, expectedOrderId: orderId, status: null,
        supplies: { life_jackets: jackets }, expectedSuppliesVersion: 0, datasetMode: 'replay',
      })))
    steps.push(step('supplies-lease', 'Concurrent supplies updates against version 0',
      'Exactly one 201; the rest 409 stale_supplies',
      supplies, count(supplies, (a) => a.status === 201) === 1 && count(supplies, (a) => a.status === 409 && a.code === 'stale_supplies') === supplies.length - 1))

    // 7. A status update holding an old order id is refused.
    const stale = await fire(send, 'on_scene with a stale order id', '/api/companion', newKey(), {
      action: 'field_update', incidentId: stormIncident, expectedOrderId: 'DSP-STALE', status: 'on_scene', datasetMode: 'replay',
    })
    const fresh = await fire(send, 'on_scene with the current order id', '/api/companion', newKey(), {
      action: 'field_update', incidentId: stormIncident, expectedOrderId: orderId, status: 'on_scene', datasetMode: 'replay',
    })
    steps.push(step('order-lease', 'Field status with a stale order id, then the current one',
      '409 stale_order, then 201', [stale, fresh], stale.status === 409 && stale.code === 'stale_order' && fresh.status === 201))

    // 8. Live screens cannot act on the simulation.
    const live = await fire(send, 'dispatch from a live screen', '/api/sena', newKey(), { action: 'dispatch', incidentId: raceIncident, unitId: unitB, priority: 'high', missionBrief: 'Race check', datasetMode: 'live_demo' })
    steps.push(step('dataset-isolation', 'A live-mode dispatch aimed at simulation records',
      '409 dataset_mismatch', [live], live.status === 409 && live.code === 'dataset_mismatch'))
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  } finally {
    if (runId) {
      await send('/api/companion', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'race_teardown', runId }) }).catch(() => undefined)
    }
  }

  return { runId, startedAt, finishedAt: new Date().toISOString(), steps, passed: !error && steps.length > 0 && steps.every((s) => s.verdict === 'pass'), error }
}

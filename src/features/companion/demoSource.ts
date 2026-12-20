// In-browser demo data for the companion. It never makes a network call, holds no
// credentials and cannot read or write any ABHEDYA record: every report, incident,
// unit and supply count lives in this browser tab (sessionStorage) and is labelled
// as simulated. It follows the same rules as the live API (order and supplies
// leases, replays of identical requests) so the demo behaves like the real thing.
import type { AreaContext, Assignment, FieldStatus, Health, MyReport, ReportDraft, ServiceStatus, SupplyItem } from './api'
import { CompanionError } from './errors.ts'
import type { CompanionSource } from './source'

const STORAGE_KEY = 'abhedya.companion.demo.v1'

/** Seconds after submission at which a demo report reaches each stage. */
export const DEMO_TIMELINE = { verified: 8, dispatched: 15, enRoute: 30, onScene: 55, resolved: 90 } as const

interface DemoReport {
  id: string
  draft: ReportDraft
  createdAt: number
}
interface DemoState {
  seq: number
  reports: DemoReport[]
  assignments: Assignment[]
  fieldSeq: number
  /** Results of earlier requests, keyed by their exact payload, replayed like an Idempotency-Key. */
  replays: Record<string, unknown>
}

export interface DemoOptions {
  now?: () => number
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}

const iso = (ms: number) => new Date(ms).toISOString()

function seedAssignments(now: number): Assignment[] {
  const base = {
    category: 'flooding' as const, status: 'in_progress', verification: 'verified', district: 'Udupi', simulated: true, incidentId: null,
  }
  return [
    {
      ...base, reportId: 'DEMO-INC-101', assignedReportId: 'DEMO-INC-101', urgency: 'critical',
      summary: '[DEMO] Two elderly residents on a roof, water at first-floor level',
      locality: 'Hangarkatta', taluk: 'Brahmavar', latitude: 13.4547, longitude: 74.7066, peopleTrapped: 2, peopleAffected: 4,
      order: { id: 'DEMO-DSP-11', status: 'dispatched', priority: 'critical', missionBrief: 'Boat rescue. Approach from the jetty road; the bridge is under water.', dispatchedAt: iso(now - 9 * 60_000), updatedAt: iso(now - 9 * 60_000) },
      unit: { id: 'DEMO-UNIT-2', name: 'Demo Boat Team 2', agency: 'SDRF', status: 'deployed', personnel: 6 },
      supplies: { items: { life_jackets: 10, drinking_water_litres: 40, first_aid_kits: 3, fuel_litres: 25 }, version: 1, updatedAt: iso(now - 20 * 60_000) },
      field: null,
    },
    {
      ...base, reportId: 'DEMO-INC-102', assignedReportId: 'DEMO-INC-102', urgency: 'high', category: 'medical_assistance',
      summary: '[DEMO] Road cut off; a pregnant woman needs transport to hospital',
      locality: 'Kandlur', taluk: 'Kundapura', latitude: 13.6337, longitude: 74.7553, peopleTrapped: null, peopleAffected: 1,
      order: { id: 'DEMO-DSP-12', status: 'en_route', priority: 'high', missionBrief: 'Carry a stretcher; ambulance waiting at the highway junction.', dispatchedAt: iso(now - 25 * 60_000), updatedAt: iso(now - 6 * 60_000) },
      unit: { id: 'DEMO-UNIT-5', name: 'Demo Rescue Team 5', agency: 'Fire & Emergency', status: 'deployed', personnel: 4 },
      supplies: null,
      field: { status: 'en_route', note: 'Taking the coastal road', at: iso(now - 6 * 60_000), by: 'Demo responder', rescuedCount: null },
    },
    {
      ...base, reportId: 'DEMO-INC-103', assignedReportId: 'DEMO-INC-103', urgency: 'medium', category: 'shelter_required', status: 'verified',
      summary: '[DEMO] Twelve families need shelter after the school flooded',
      locality: 'Kota', taluk: 'Brahmavar', latitude: null, longitude: null, peopleTrapped: null, peopleAffected: 40,
      order: null, unit: null, supplies: null, field: null,
    },
  ]
}

function fresh(now: number): DemoState {
  return { seq: 0, reports: [], assignments: seedAssignments(now), fieldSeq: 0, replays: {} }
}

/** The stage a demo report has reached, from how long ago it was sent. */
function reportView(r: DemoReport, now: number): MyReport {
  const age = (now - r.createdAt) / 1000
  const at = (s: number) => iso(r.createdAt + s * 1000)
  const reached = (s: number) => age >= s
  const history: Array<{ status: string; at: string }> = [{ status: 'submitted', at: at(0) }]
  if (reached(DEMO_TIMELINE.dispatched)) history.push({ status: 'in_progress', at: at(DEMO_TIMELINE.dispatched) })
  if (reached(DEMO_TIMELINE.resolved)) history.push({ status: 'resolved', at: at(DEMO_TIMELINE.resolved) })
  const stage = reached(DEMO_TIMELINE.resolved) ? 'resolved'
    : reached(DEMO_TIMELINE.onScene) ? 'on_scene'
    : reached(DEMO_TIMELINE.enRoute) ? 'en_route'
    : reached(DEMO_TIMELINE.dispatched) ? 'dispatched' : null
  const trapped = r.draft.reportedImpacts?.peopleTrapped ?? 0
  return {
    id: r.id,
    summary: r.draft.summary,
    urgency: r.draft.urgency,
    category: r.draft.category,
    status: reached(DEMO_TIMELINE.resolved) ? 'resolved' : reached(DEMO_TIMELINE.dispatched) ? 'in_progress' : 'submitted',
    verification: reached(DEMO_TIMELINE.verified) ? 'verified' : 'pending',
    createdAt: at(0),
    updatedAt: history[history.length - 1].at,
    locality: r.draft.location.locality,
    district: r.draft.location.district,
    incidentId: stage ? `DEMO-INC-${r.id.slice(-3)}` : null,
    reportsInIncident: 1,
    history,
    response: stage ? {
      stage,
      agency: 'SDRF (demo)',
      updatedAt: history[history.length - 1].at,
      field: stage === 'resolved' ? { status: 'rescued', at: at(DEMO_TIMELINE.resolved), rescuedCount: trapped } : null,
    } : null,
  }
}

const refuse = (status: number, code: string, message: string, details?: unknown) => new CompanionError(message, status, code, details ?? null)

export function createDemoSource(options: DemoOptions = {}): CompanionSource {
  const now = options.now ?? (() => Date.now())
  const storage = options.storage === undefined
    ? (typeof window !== 'undefined' ? window.sessionStorage : null)
    : options.storage

  const load = (): DemoState => {
    try {
      const raw = storage?.getItem(STORAGE_KEY)
      if (raw) return JSON.parse(raw) as DemoState
    } catch { /* fall through to a fresh simulation */ }
    return fresh(now())
  }
  let state = load()
  const save = () => { try { storage?.setItem(STORAGE_KEY, JSON.stringify(state)) } catch { /* storage full or blocked: keep in memory */ } }
  save()

  /** Same payload, same answer: a repeated request replays the first result. */
  const once = <T extends object>(key: string, run: () => T): T & { replayed: boolean } => {
    if (key in state.replays) return { ...(state.replays[key] as T), replayed: true }
    const result = run()
    state.replays[key] = result
    save()
    return { ...result, replayed: false }
  }

  return {
    kind: 'demo',
    pollMs: 3_000,

    async serviceStatus(): Promise<ServiceStatus> {
      return { checkedAt: iso(now()), effectiveMode: 'demo', automationLive: false, message: 'Demo mode: simulated data in this browser only. Nothing is sent to responders.' }
    },

    async health(): Promise<Health> {
      return {
        checkedAt: iso(now()), configuredCap: null, effectiveMode: 'manual', automationLive: false,
        reason: 'Demo mode: no agents are connected; field updates change simulated records in this browser only.',
        ttl: { healthySeconds: 30, deadSeconds: 120 }, agents: [],
      }
    },

    async context(p): Promise<AreaContext> {
      const t = now()
      const others = state.reports.filter((r) => r.draft.location.locality.toLowerCase() === p.locality.trim().toLowerCase()).length
      return {
        computedAt: iso(t),
        basis: p.lat !== null && p.lat !== undefined && p.lng !== null && p.lng !== undefined ? 'distance' : 'locality',
        radiusKm: 2,
        windowHours: 24,
        sameAreaReports: 3 + Math.max(0, others - 1),
        weather: {
          source: 'Simulated river gauge (demo)', observedAt: iso(t - 12 * 60_000), ageMinutes: 12,
          rainfallMm: 14, rainfall24hMm: 182, windKmh: 34, riverLevelM: 6.3, riverDangerLevelM: 6,
        },
        risk: { level: 'high', score: 0.78, assessedAt: iso(t - 15 * 60_000) },
      }
    },

    async myReports(): Promise<MyReport[]> {
      const t = now()
      return state.reports.map((r) => reportView(r, t)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },

    async assignments(): Promise<Assignment[]> {
      return structuredClone(state.assignments)
    },

    async openIncidents(): Promise<Assignment[]> {
      return []
    },

    async claim() {
      throw refuse(409, 'no_active_dispatch', 'Practice mode has no open incidents to claim.')
    },

    async submitReport(report: ReportDraft) {
      if (!report.summary?.trim() || !report.location?.locality?.trim()) {
        throw refuse(422, 'invalid_report', 'Describe what is happening and where.')
      }
      return once(JSON.stringify(['report', report]), () => {
        state.seq += 1
        const id = `DEMO-${String(state.seq).padStart(4, '0')}`
        state.reports.push({ id, draft: report, createdAt: now() })
        return { reportId: id, status: 'submitted', requestHash: 'demo' }
      })
    },

    async fieldUpdate(u) {
      const key = JSON.stringify(['field', u])
      if (key in state.replays) return once(key, () => ({}) as never)
      const a = state.assignments.find((x) => x.reportId === u.incidentId)
      if (!a) throw refuse(404, 'incident_not_found', 'Incident not found.')
      if (!a.order || ['resolved', 'cancelled'].includes(a.order.status)) throw refuse(409, 'no_active_dispatch', 'This incident has no active dispatch.')
      if (u.expectedOrderId !== a.order.id) throw refuse(409, 'stale_order', 'The dispatch changed since you loaded it.', { currentOrderId: a.order.id })
      if (u.status === null && !u.supplies) throw refuse(400, 'invalid_input', 'Send a status, supplies, or both.')
      if (u.status === 'blocked' && (u.note ?? '').trim().length < 3) throw refuse(400, 'invalid_input', 'Say what is blocking the team.')
      if (u.status === 'rescued' && !(Number.isInteger(u.rescuedCount) && (u.rescuedCount ?? -1) >= 0)) {
        throw refuse(400, 'invalid_input', 'Rescued needs the number of people rescued (0 or more).')
      }
      if (u.supplies) {
        const current = a.supplies ?? { items: {}, version: 0, updatedAt: null }
        if ((u.expectedSuppliesVersion ?? -1) !== current.version) {
          throw refuse(409, 'stale_supplies', 'Someone updated these supplies first.', { currentVersion: current.version, items: current.items })
        }
        for (const [item, n] of Object.entries(u.supplies)) {
          if (!Number.isInteger(n) || (n as number) < 0) throw refuse(400, 'invalid_input', `Supply ${item} must be a whole number of 0 or more.`)
        }
      }

      return once(key, () => {
        const t = iso(now())
        const order = a.order!
        if (u.supplies) {
          const current = a.supplies ?? { items: {}, version: 0, updatedAt: null }
          a.supplies = { items: { ...current.items, ...(u.supplies as Partial<Record<SupplyItem, number>>) }, version: current.version + 1, updatedAt: t }
        }
        const status = u.status as FieldStatus | null
        if (status === 'en_route' || status === 'on_scene') order.status = status
        if (status === 'rescued') {
          order.status = 'resolved'
          if (a.unit) a.unit.status = 'available'
        }
        order.updatedAt = t
        if (status) {
          a.field = { status, note: u.note?.trim() || null, at: t, by: 'Demo responder', rescuedCount: status === 'rescued' ? (u.rescuedCount ?? 0) : null }
        }
        state.fieldSeq += 1
        return {
          order: { status: order.status },
          unitStatus: a.unit?.status ?? 'unknown',
          supplies: u.supplies && a.supplies ? { items: a.supplies.items as Record<string, number>, version: a.supplies.version } : null,
          fieldReportId: state.fieldSeq,
        }
      })
    },
  }
}

/** Starts the demo again from the seeded scenario. */
export function resetDemo(storage: Pick<Storage, 'removeItem'> | null = typeof window !== 'undefined' ? window.sessionStorage : null) {
  try { storage?.removeItem(STORAGE_KEY) } catch { /* nothing stored */ }
}

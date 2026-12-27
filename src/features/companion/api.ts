import { idempotencyKeyFor } from '../../lib/apiClient'
import { supabase } from '../../lib/supabase'
import type { RaceResponse, RaceTransport } from './raceCheck'
import { CompanionError } from './errors'
import type { CompanionSource } from './source'
import { classify, type PreparedWrite, type SendOutcome } from './outbox'

// Typed client for /api/companion. Every write sends an Idempotency-Key header; an
// identical request keeps its key until it succeeds, so retries replay.

export type Urgency = 'low' | 'medium' | 'high' | 'critical'
export type Category = 'flooding' | 'waterlogging' | 'blocked_road' | 'damaged_infrastructure' | 'medical_assistance' | 'shelter_required' | 'food_water' | 'other'
export type Need = 'rescue' | 'medical' | 'evacuation' | 'shelter' | 'food_water' | 'transport' | 'other'
export type FieldStatus = 'en_route' | 'on_scene' | 'rescued' | 'blocked'
export type DatasetMode = 'live_demo' | 'replay' | 'qa'

import type { SupplyItem } from './supplies'
export { SUPPLY_ITEMS, type SupplyItem } from './supplies'

export interface ReportDraft {
  reportType: 'sos' | 'incident' | 'assistance'
  category: Category
  urgency: Urgency
  location: { label: string; locality: string; taluk: string; district: string; latitude?: number; longitude?: number; source: 'manual' | 'device'; accuracyM?: number }
  assistanceNeeds: Need[]
  summary: string
  details: string
  reportedImpacts?: { peopleAffected?: number; peopleTrapped?: number }
  reporter: { name: string; phone: string; contactPreference: 'phone' | 'sms' | 'voice' | 'none' }
}

export interface ServiceStatus { checkedAt: string; effectiveMode: string; automationLive: boolean; message: string }
export interface Health {
  checkedAt: string
  configuredCap: string | null
  effectiveMode: 'automatic' | 'supervised' | 'shadow' | 'degraded' | 'manual'
  automationLive: boolean
  reason: string | null
  ttl: { healthySeconds: number; deadSeconds: number }
  agents: Array<{ agent: string; enabled: boolean; lastHeartbeatAt: string | null; ageSeconds: number | null; state: 'healthy' | 'stale' | 'dead' | 'never' | 'disabled' }>
}
export interface AreaContext {
  computedAt: string
  basis: 'distance' | 'locality'
  radiusKm: number
  windowHours: number
  sameAreaReports: number
  weather: null | { source: string; observedAt: string; ageMinutes: number; rainfallMm: number | null; rainfall24hMm: number | null; windKmh: number | null; riverLevelM: number | null; riverDangerLevelM: number | null }
  risk: null | { level: 'low' | 'moderate' | 'high' | 'severe'; score: number; assessedAt: string }
}
export interface MyReport {
  id: string
  summary: string
  urgency: Urgency
  category: Category
  status: string
  verification: string
  createdAt: string
  updatedAt: string
  locality: string
  district: string
  incidentId: string | null
  reportsInIncident: number
  history: Array<{ status: string; at: string }>
  response: null | { stage: string; agency: string; updatedAt: string; field: null | { status: string; at: string; rescuedCount: number | null } }
  /** Set when the response team closed the report without a dispatch (only the category is shared). */
  dismissal?: null | { category: string; message: string; at: string }
}
export type NotificationKind = 'report_received' | 'under_review' | 'team_assigned' | 'team_on_the_way'
  | 'responder_update' | 'incident_resolved' | 'report_closed' | 'team_message' | 'clarification'
/** A question NIRIKSHA asks about the citizen's own report when another report contradicts it. */
export interface Clarification { id: number; kind?: 'contradiction' | 'checkin'; reportId: string; question: string; answer: 'yes' | 'no' | 'unsure' | null; askedAt: string; answeredAt: string | null; open: boolean }
/** An in-app notification about the citizen's own report, recorded by the database when its status changed. */
export interface CitizenNotification {
  id: number
  kind: NotificationKind
  title: string
  body: string
  reportId: string
  incidentId: string | null
  createdAt: string
  readAt: string | null
}
export interface NotificationFeed { unread: number; items: CitizenNotification[] }

/** Read-only evidence for the assigned responder: what is verified, confirmed, disputed and unknown. */
export interface IncidentEvidence {
  reportId: string
  incidentId: string | null
  report: { category: string; urgency: string; summary: string; locality: string; district: string; peopleTrapped: number | null; injured: number | null; vulnerable: number | null; needs: string[]; verification: string; identityUnverified: boolean }
  assessment: null | { priority: string; score: number; confidence: number; rules: string; assessedAt: string; reviewRequired: boolean; reviewReasons: string[]; factors: Array<{ label: string; points: number }> }
  picture: null | { summary: string; reportCount: number; reporterCount: number; confirmed: string[]; conflicts: Array<{ severity: 'hard' | 'soft'; statement: string }>; unconfirmed: string[]; unknown: string[] }
  checks: string[]
}

export interface Assignment {
  reportId: string
  assignedReportId: string
  incidentId: string | null
  summary: string
  urgency: Urgency
  category: Category
  status: string
  verification: string
  locality: string
  taluk: string
  district: string
  latitude: number | null
  longitude: number | null
  peopleTrapped: number | null
  peopleAffected: number | null
  simulated: boolean
  order: null | { id: string; status: string; priority: string; missionBrief: string; dispatchedAt: string; updatedAt: string }
  unit: null | { id: string; name: string; agency: string; status: string; personnel: number }
  supplies: null | { items: Partial<Record<SupplyItem, number>>; version: number; updatedAt: string | null }
  field: null | { status: string; note: string | null; at: string; by: string; rescuedCount: number | null }
}

export { CompanionError }

/** Supplies the access token of the session a request runs as; undefined when there is none. */
export type TokenGetter = () => Promise<string | undefined>

/** The main ABHEDYA sign-in (citizens with accounts, responders, administrators). */
const mainToken: TokenGetter = async () => (supabase ? (await supabase.auth.getSession()).data.session?.access_token : undefined)

/** Raw fetch that keeps the status, code and headers. */
async function send(path: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }, getToken: TokenGetter = mainToken): Promise<RaceResponse> {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const token = await getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  let res: Response
  try {
    res = await fetch(path, { method: init.method, headers, body: init.body })
  } catch {
    throw new CompanionError('No connection. Nothing was sent; check your network and try again.', 0, 'network_error', null)
  }
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try { body = text ? JSON.parse(text) : {} } catch { body = { error: text } }
  return {
    status: res.status,
    body,
    headers: { 'idempotent-replayed': res.headers.get('Idempotent-Replayed') ?? undefined, 'idempotency-payload-hash': res.headers.get('Idempotency-Payload-Hash') ?? undefined },
  }
}
export const raceTransport: RaceTransport = (path, init) => send(path, init)

const refusal = (res: RaceResponse) =>
  new CompanionError(String(res.body.error ?? `Request failed with HTTP ${res.status}`), res.status, (res.body.code as string) ?? null, res.body.details)

export type FieldUpdateInput = { incidentId: string; expectedOrderId: string; status: FieldStatus | null; note?: string; rescuedCount?: number; supplies?: Partial<Record<SupplyItem, number>>; expectedSuppliesVersion?: number; datasetMode: DatasetMode }

/**
 * The companion API as one session. `keyFor` supplies Idempotency-Keys: an identical
 * request keeps its key, so a double click or a retry replays the first result.
 */
export function createCompanionClient(getToken: TokenGetter, keyFor: (signature: string) => string = idempotencyKeyFor) {
  const mutate = async <T,>(body: Record<string, unknown>, signature: string): Promise<T & { replayed: boolean }> => {
    const res = await send('/api/companion', { method: 'POST', headers: { 'Idempotency-Key': keyFor(signature) }, body: JSON.stringify(body) }, getToken)
    if (res.status >= 400) throw refusal(res)
    return { ...(res.body as T), replayed: res.headers['idempotent-replayed'] === 'true' }
  }
  /** The request a write would make, with the key its first attempt uses, for the offline outbox. */
  const prepare = (kind: PreparedWrite['kind'], payload: ReportDraft | FieldUpdateInput): PreparedWrite =>
    kind === 'report'
      ? { kind, body: { action: 'report', report: payload }, key: keyFor(JSON.stringify(['report', payload])) }
      : { kind, body: { action: 'field_update', ...payload }, key: keyFor(JSON.stringify(['field', payload])) }
  /** Sends a prepared write with its own key; never throws. */
  const sendPrepared = async (p: PreparedWrite): Promise<SendOutcome> => {
    try {
      const res = await send('/api/companion', { method: 'POST', headers: { 'Idempotency-Key': p.key }, body: JSON.stringify(p.body) }, getToken)
      return classify(res.status, res.body)
    } catch (error) {
      return { ok: false, retry: true, message: error instanceof Error ? error.message : 'No connection.' }
    }
  }
  const view = async <T,>(name: string, params: Record<string, string | number | null | undefined> = {}): Promise<T> => {
    const q = new URLSearchParams({ view: name })
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, String(v))
    const res = await send(`/api/companion?${q}`, { method: 'GET' }, getToken)
    if (res.status >= 400) throw refusal(res)
    return res.body as T
  }
  return {
    serviceStatus: async () => (await view<{ status: ServiceStatus }>('status')).status,
    health: async () => (await view<{ health: Health }>('health')).health,
    context: async (p: { lat?: number | null; lng?: number | null; locality: string; district: string }) =>
      (await view<{ context: AreaContext }>('context', { lat: p.lat, lng: p.lng, locality: p.locality, district: p.district })).context,
    myReports: async () => (await view<{ reports: MyReport[] }>('my-reports')).reports,
    notifications: async () => (await view<{ notifications: NotificationFeed }>('notifications')).notifications,
    markNotificationsRead: async (ids: number[] | null) => {
      const res = await send('/api/companion', { method: 'POST', body: JSON.stringify({ action: 'mark_read', ids }) }, getToken)
      if (res.status >= 400) throw refusal(res)
      return (res.body as { result: { marked: number } }).result
    },
    questions: async () => (await view<{ questions: Clarification[] }>('questions')).questions,
    answerQuestion: async (id: number, answer: 'yes' | 'no' | 'unsure') => {
      const res = await send('/api/companion', { method: 'POST', body: JSON.stringify({ action: 'answer', id, answer }) }, getToken)
      if (res.status >= 400) throw refusal(res)
      return (res.body as { result: { ok: boolean; code?: string; message?: string } }).result
    },
    assignments: async (mode: DatasetMode) => (await view<{ assignments: Assignment[] }>('assignments', { mode })).assignments,
    evidence: async (reportId: string, mode: DatasetMode) => (await view<{ evidence: IncidentEvidence }>('evidence', { reportId, mode })).evidence,
    openIncidents: async (mode: DatasetMode) => (await view<{ incidents: Assignment[] }>('open-incidents', { mode })).incidents,
    raceEnabled: async () => (await view<{ enabled: boolean }>('race')).enabled,
    submitReport: (report: ReportDraft) =>
      mutate<{ reportId: string; status: string; requestHash: string; identity?: 'unverified' | 'account' }>({ action: 'report', report }, JSON.stringify(['report', report])),
    claim: (reportId: string, datasetMode: DatasetMode) =>
      mutate<{ reportId: string; orderId: string; alreadyYours: boolean }>({ action: 'claim', reportId, datasetMode }, JSON.stringify(['claim', reportId, datasetMode])),
    prepare,
    sendPrepared,
    fieldUpdate: (u: FieldUpdateInput) =>
      mutate<{ order: { status: string }; unitStatus: string; supplies: { items: Record<string, number>; version: number } | null; fieldReportId: number }>(
        { action: 'field_update', ...u }, JSON.stringify(['field', u])),
  }
}
export type CompanionClient = ReturnType<typeof createCompanionClient>

/** The companion API as the main signed-in session. */
export const companion = createCompanionClient(mainToken)

/** A companion client as a data source for the companion screens. */
export function sourceFrom(client: CompanionClient, pollMs = 20_000): CompanionSource {
  return {
    kind: 'live',
    pollMs,
    serviceStatus: client.serviceStatus,
    health: client.health,
    context: client.context,
    myReports: client.myReports,
    notifications: client.notifications,
    markNotificationsRead: client.markNotificationsRead,
    questions: client.questions,
    answerQuestion: client.answerQuestion,
    assignments: client.assignments,
    openIncidents: client.openIncidents,
    evidence: client.evidence,
    submitReport: client.submitReport,
    claim: client.claim,
    fieldUpdate: client.fieldUpdate,
    prepare: client.prepare,
    sendPrepared: client.sendPrepared,
  }
}

/** The authenticated API as a companion data source. */
export const liveSource: CompanionSource = sourceFrom(companion)

import { createContext, useContext } from 'react'
import type { PreparedWrite, SendOutcome } from './outbox'
import type { AreaContext, Assignment, Clarification, DatasetMode, FieldStatus, Health, IncidentEvidence, MyReport, NotificationFeed, ReportDraft, ServiceStatus, SupplyItem } from './api'

/**
 * Where the companion screens get their data. `live` is the authenticated API
 * (/api/companion); `demo` is an in-browser simulation that never makes a network
 * call (practice only). The screens are identical; only the source differs.
 */
export interface CompanionSource extends CompanionSourceOffline {
  kind: 'live' | 'demo'
  /** 'public': an anonymous reporting session, never the main ABHEDYA sign-in. */
  audience?: 'public'
  /** How often trackers and lists refresh. */
  pollMs: number
  serviceStatus(): Promise<ServiceStatus>
  health(): Promise<Health>
  context(p: { lat?: number | null; lng?: number | null; locality: string; district: string }): Promise<AreaContext>
  myReports(): Promise<MyReport[]>
  /** In-app notifications about the citizen's own reports (live sources only). */
  notifications?(): Promise<NotificationFeed>
  markNotificationsRead?(ids: number[] | null): Promise<{ marked: number }>
  /** NIRIKSHA's questions about the citizen's own reports (live sources only). */
  questions?(): Promise<Clarification[]>
  answerQuestion?(id: number, answer: 'yes' | 'no' | 'unsure'): Promise<{ ok: boolean; code?: string; message?: string }>
  assignments(mode: DatasetMode): Promise<Assignment[]>
  /** Read-only evidence for an assigned incident (live sources only). */
  evidence?(reportId: string, mode: DatasetMode): Promise<IncidentEvidence>
  /** Dispatched incidents no responder holds yet. */
  openIncidents(mode: DatasetMode): Promise<Assignment[]>
  claim(reportId: string, datasetMode: DatasetMode): Promise<{ reportId: string; orderId: string; alreadyYours: boolean; replayed: boolean }>
  submitReport(report: ReportDraft): Promise<{ reportId: string; status: string; requestHash: string; identity?: 'unverified' | 'account'; replayed: boolean }>
  fieldUpdate(u: {
    incidentId: string
    expectedOrderId: string
    status: FieldStatus | null
    note?: string
    rescuedCount?: number
    supplies?: Partial<Record<SupplyItem, number>>
    expectedSuppliesVersion?: number
    datasetMode: DatasetMode
  }): Promise<{ order: { status: string }; unitStatus: string; supplies: { items: Record<string, number>; version: number } | null; fieldReportId: number; replayed: boolean }>
}


export interface CompanionSourceOffline {
  /** The request a write would make, keyed as its first attempt (live sources only). */
  prepare?(kind: PreparedWrite['kind'], payload: ReportDraft | Parameters<CompanionSource['fieldUpdate']>[0]): PreparedWrite
  /** Sends a prepared write with its own key (live sources only). */
  sendPrepared?(write: PreparedWrite): Promise<SendOutcome>
}

export const CompanionSourceContext = createContext<CompanionSource | null>(null)

export function useCompanionSource(): CompanionSource {
  const source = useContext(CompanionSourceContext)
  if (!source) throw new Error('Companion screens need a CompanionSourceContext provider.')
  return source
}

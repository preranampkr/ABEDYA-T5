import { publicReporterClient } from '../../lib/supabase'
import { createCompanionClient, sourceFrom } from './api'
import { CompanionError } from './errors'
import type { CompanionSource } from './source'

// Public Victim reporting: a Supabase anonymous session, created only when the person
// sends their first report. It is an unverified identity: a citizen, never a responder,
// and the database limits how often it can report. It survives a refresh, so
// "Your reports" keeps tracking what this device sent.

const KEYS = 'abhedya.public-reporter.keys.v1'

/** Session token when one exists; never creates a session. */
async function currentToken(): Promise<string | undefined> {
  if (!publicReporterClient) return undefined
  return (await publicReporterClient.auth.getSession()).data.session?.access_token
}

/** The session token, signing in anonymously on first use. */
async function ensureToken(): Promise<string> {
  if (!publicReporterClient) {
    throw new CompanionError('Reporting is not configured on this server.', 503, 'not_configured', null)
  }
  const existing = await currentToken()
  if (existing) return existing
  const { data, error } = await publicReporterClient.auth.signInAnonymously()
  if (error || !data.session) {
    const disabled = /anonymous sign-ins are disabled/i.test(error?.message ?? '')
    throw new CompanionError(
      disabled
        ? 'Public reporting is not switched on for this server yet. Nothing was sent. If anyone is in danger, call 112.'
        : 'Could not start a reporting session. Nothing was sent; check your connection and try again. If anyone is in danger, call 112.',
      disabled ? 503 : 0, disabled ? 'public_reporting_disabled' : 'session_failed', null)
  }
  return data.session.access_token
}

/** Idempotency-Keys that survive a refresh: resending the same report replays it, never duplicates it. */
function persistentKeyFor(signature: string): string {
  let map: Record<string, string> = {}
  try { map = JSON.parse(localStorage.getItem(KEYS) ?? '{}') as Record<string, string> } catch { map = {} }
  let key = map[signature]
  if (!key) {
    key = `abh-pub-${crypto.randomUUID()}`
    const entries = Object.entries(map).slice(-19)
    map = Object.fromEntries([...entries, [signature, key]])
    try { localStorage.setItem(KEYS, JSON.stringify(map)) } catch { /* storage blocked: the key still lasts this page */ }
  }
  return key
}

const viewer = createCompanionClient(currentToken)
const sender = createCompanionClient(ensureToken, persistentKeyFor)

/** True once this device has a reporting session (it has sent a report before). */
export async function hasPublicSession(): Promise<boolean> {
  return Boolean(await currentToken())
}

const noSession = () => new CompanionError('No reports from this device yet.', 401, 'no_session', null)

export const publicVictimSource: CompanionSource = {
  ...sourceFrom(viewer, 15_000),
  audience: 'public',
  async serviceStatus() {
    if (!(await currentToken())) throw noSession()
    return viewer.serviceStatus()
  },
  async context(p) {
    if (!(await currentToken())) throw noSession()
    return viewer.context(p)
  },
  async myReports() {
    return (await currentToken()) ? viewer.myReports() : []
  },
  async notifications() {
    return (await currentToken()) ? viewer.notifications() : { unread: 0, items: [] }
  },
  async markNotificationsRead(ids) {
    return (await currentToken()) ? viewer.markNotificationsRead(ids) : { marked: 0 }
  },
  async questions() {
    return (await currentToken()) ? viewer.questions() : []
  },
  submitReport: sender.submitReport,
  prepare: sender.prepare,
  sendPrepared: sender.sendPrepared,
}

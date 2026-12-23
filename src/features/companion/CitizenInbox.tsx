import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Bell, CheckCheck, CircleHelp, KeyRound, Mail } from 'lucide-react'
import type { CitizenNotification, Clarification, NotificationFeed } from './api'
import { emailAccessState, requestEmailCode, signOutPublic, verifyEmailCode, type EmailAccessState } from './publicEmailAccess'
import { useCompanionSource } from './source'

const ANSWER_WORD = { yes: 'Yes', no: 'No', unsure: 'Not sure' } as const
// A check-in asks "are you safe?": plain yes/no is too easy to misread under stress.
const CHECKIN_WORD = { yes: "Yes, we're safe", no: 'No, we need help', unsure: 'Not sure' } as const
const wordsFor = (q: Clarification) => (q.kind === 'checkin' ? CHECKIN_WORD : ANSWER_WORD)

/**
 * NIRIKSHA's questions about the citizen's own reports, asked when another report about the same
 * place says something different. The answer goes to the officer deciding; it never sends, recalls
 * or cancels a team by itself. Shown only when there is a question.
 */
export function QuestionsPanel({ refreshKey }: { refreshKey: string }) {
  const companion = useCompanionSource()
  const [items, setItems] = useState<Clarification[] | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  const load = useCallback(async () => {
    if (!companion.questions) return
    try { setItems(await companion.questions()) } catch { /* no session or no access: nothing to ask */ }
  }, [companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), companion.pollMs)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load, refreshKey, companion.pollMs])
  if (!companion.questions || !items || items.length === 0) return null
  const answer = async (q: Clarification, value: 'yes' | 'no' | 'unsure') => {
    if (!companion.answerQuestion) return
    setBusy(q.id); setNote(null)
    try {
      const r = await companion.answerQuestion(q.id, value)
      setNote(r.ok ? 'Thank you. Your answer has been passed to the response team.' : r.message ?? 'Your answer could not be saved.')
      await load()
    } catch (e) { setNote(e instanceof Error ? e.message : 'Your answer could not be saved.') } finally { setBusy(null) }
  }
  return (
    <section className="cmp-card" aria-labelledby="cmp-questions">
      <h2 id="cmp-questions"><CircleHelp size={18} aria-hidden="true" /> Questions for you</h2>
      {note && <p className="cmp-muted" role="status">{note}</p>}
      <ul className="cmp-inbox">
        {items.map((q) => (
          <li key={q.id} className={q.open && !q.answer ? 'is-unread' : ''}>
            <div className="cmp-inbox-item" style={{ cursor: 'default' }}>
              <strong>{q.question}</strong>
              <span className="cmp-muted">About report {q.reportId}</span>
              {q.open ? (
                <span className="cmp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {(['yes', 'no', 'unsure'] as const).map((v) => (
                    <button key={v} type="button" className={`cmp-btn ${q.answer === v ? 'cmp-btn-primary' : 'cmp-btn-quiet'}`} disabled={busy === q.id}
                      aria-pressed={q.answer === v} onClick={() => void answer(q, v)}>{wordsFor(q)[v]}</button>
                  ))}
                </span>
              ) : <span className="cmp-muted">{q.answer ? `You answered: ${wordsFor(q)[q.answer]}. ` : ''}A person has decided. Thank you.</span>}
              {q.open && q.answer && <span className="cmp-muted">You answered: {wordsFor(q)[q.answer]}. You can change it until a person decides.</span>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * The citizen's in-app notifications: recorded by the database when their own report's
 * status changed, plus messages from the response team that a person approved. Unread ones
 * are marked; opening the list does not mark anything read until the person says so.
 */
export function NotificationsPanel({ refreshKey }: { refreshKey: string }) {
  const companion = useCompanionSource()
  const [feed, setFeed] = useState<NotificationFeed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    if (!companion.notifications) return
    try { setFeed(await companion.notifications()); setError(null) } catch (e) { setError(e instanceof Error ? e.message : 'Could not load your notifications') }
  }, [companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), companion.pollMs)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load, refreshKey, companion.pollMs])

  if (!companion.notifications) return null
  const markAll = async () => {
    if (!companion.markNotificationsRead) return
    setBusy(true)
    try { await companion.markNotificationsRead(null); await load() } catch (e) { setError(e instanceof Error ? e.message : 'Could not update') } finally { setBusy(false) }
  }
  const markOne = async (n: CitizenNotification) => {
    if (n.readAt || !companion.markNotificationsRead) return
    try { await companion.markNotificationsRead([n.id]); await load() } catch { /* stays unread; shown again next refresh */ }
  }

  return (
    <section className="cmp-card" aria-labelledby="cmp-inbox">
      <div className="cmp-row">
        <h2 id="cmp-inbox"><Bell size={18} aria-hidden="true" /> Notifications{feed && feed.unread > 0 ? ` (${feed.unread} unread)` : ''}</h2>
        {feed && feed.unread > 0 && (
          <button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => void markAll()} disabled={busy}><CheckCheck size={16} aria-hidden="true" /> Mark all read</button>
        )}
      </div>
      {error && <p className="cmp-error">{error}</p>}
      {feed === null && !error && <p className="cmp-muted" role="status">Loading…</p>}
      {feed?.items.length === 0 && <p className="cmp-muted">No notifications yet. You will see one here when your report is received, reviewed, and when a team is on its way.</p>}
      <ul className="cmp-inbox">
        {feed?.items.map((n) => (
          <li key={n.id} className={n.readAt ? '' : 'is-unread'}>
            <button type="button" className="cmp-inbox-item" onClick={() => void markOne(n)} aria-label={`${n.readAt ? '' : 'Unread: '}${n.title}`}>
              <span className="cmp-inbox-head">
                {!n.readAt && <span className="cmp-unread-dot" aria-hidden="true" />}
                <strong>{n.title}</strong>
                <span className="cmp-muted">{new Date(n.createdAt).toLocaleString()}</span>
              </span>
              <span>{n.body}</span>
              <span className="cmp-muted">Report {n.reportId}{n.incidentId ? ` · incident ${n.incidentId}` : ''}{n.kind === 'team_message' ? ' · from the response team' : ''}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="cmp-muted">These appear in this app only. ABHEDYA does not send them by SMS or email.</p>
    </section>
  )
}

/** Public Victim only: keep access to this device's reports with an email code, or sign in on a new device. */
export function EmailAccessCard({ onChanged }: { onChanged: () => void }) {
  const [state, setState] = useState<EmailAccessState | null>(null)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [pending, setPending] = useState<null | 'link' | 'sign_in'>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const refresh = useCallback(async () => setState(await emailAccessState()), [])
  useEffect(() => {
    let live = true
    emailAccessState().then((s) => { if (live) setState(s) }).catch(() => {})
    return () => { live = false }
  }, [])

  if (!state || state.kind === 'unavailable') return null

  const ask = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true); setError(null); setNote(null)
    try {
      setPending(await requestEmailCode(email))
      setNote(`A code was requested for ${email.trim()}. Email delivery is not confirmed: if nothing arrives within a few minutes, check spam or ask again.`)
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not request a code.') } finally { setBusy(false) }
  }
  const verify = async (e: FormEvent) => {
    e.preventDefault()
    if (!pending) return
    setBusy(true); setError(null)
    try {
      await verifyEmailCode(email, code, pending)
      setPending(null); setCode(''); setNote(null)
      await refresh(); onChanged()
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not check the code.') } finally { setBusy(false) }
  }

  if (state.kind === 'email') {
    return (
      <section className="cmp-card" aria-labelledby="cmp-access">
        <h2 id="cmp-access"><Mail size={18} aria-hidden="true" /> Signed in</h2>
        <p className="cmp-muted">Your reports and notifications are linked to {state.email}. Use the same email on another device to see them there.</p>
        <button type="button" className="cmp-btn cmp-btn-quiet" onClick={async () => { await signOutPublic(); await refresh(); onChanged() }}>Sign out on this device</button>
      </section>
    )
  }

  return (
    <section className="cmp-card" aria-labelledby="cmp-access">
      <h2 id="cmp-access"><KeyRound size={18} aria-hidden="true" /> {state.kind === 'anonymous' ? 'Keep access to your reports' : 'Reported before on another device?'}</h2>
      <p className="cmp-muted">
        {state.kind === 'anonymous'
          ? 'Your reports from this device are kept on this device only. Add your email to follow them and their notifications from any device.'
          : 'Sign in with a code sent to your email to see your reports and notifications. You do not need an account to send a report.'}
      </p>
      {!pending ? (
        <form className="cmp-stack" onSubmit={ask}>
          <label className="cmp-field"><span>Email</span>
            <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} />
          </label>
          <button type="submit" className="cmp-btn" disabled={busy}>{busy ? 'Requesting…' : 'Email me a code'}</button>
        </form>
      ) : (
        <form className="cmp-stack" onSubmit={verify}>
          <label className="cmp-field"><span>Code from the email</span>
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={12} />
          </label>
          <div className="cmp-row">
            <button type="submit" className="cmp-btn" disabled={busy}>{busy ? 'Checking…' : 'Confirm'}</button>
            <button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => { setPending(null); setCode(''); setNote(null) }}>Use another email</button>
          </div>
        </form>
      )}
      {note && <p className="cmp-muted" role="status">{note}</p>}
      {error && <p className="cmp-error" role="alert">{error}</p>}
    </section>
  )
}

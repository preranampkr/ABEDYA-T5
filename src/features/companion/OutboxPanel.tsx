import { useState } from 'react'
import { CloudOff, RefreshCw, X } from 'lucide-react'
import { outbox, type OutboxItem } from './outbox'
import type { OutboxState } from './useOutbox'

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** What is waiting on this device. Waiting means NOT SENT: the panel never suggests otherwise. */
export function OutboxPanel({ box, kind }: { box: OutboxState; kind: OutboxItem['kind'] }) {
  const [busy, setBusy] = useState(false)
  const mine = box.items.filter((i) => i.kind === kind)
  const recent = box.recentlySent.filter((s) => s.kind === kind).slice(0, 3)
  if (mine.length === 0 && recent.length === 0 && !box.offline) return null
  const waiting = mine.filter((i) => i.state === 'waiting')
  const refused = mine.filter((i) => i.state === 'refused')
  const retry = async () => { setBusy(true); try { await box.flush() } finally { setBusy(false) } }
  return (
    <section className="cmp-card cmp-outbox" aria-live="polite">
      {box.offline && <p className="cmp-note"><CloudOff size={16} aria-hidden="true" /> <strong>No connection.</strong> {kind === 'report'
        ? 'You can still write a report: it is saved on this phone and sent automatically when there is signal. If anyone is in danger, call 112.'
        : 'Updates are saved on this phone and sent in order when there is signal.'}</p>}
      {waiting.length > 0 && (
        <>
          <h2><CloudOff size={18} aria-hidden="true" /> NOT SENT YET: {waiting.length} waiting for signal</h2>
          <ul className="cmp-list">
            {waiting.map((i) => (
              <li key={i.id}><strong>{i.label}</strong>
                <p className="cmp-muted">Written {time(i.createdAt)}{i.attempts > 0 ? ` · tried ${i.attempts} time${i.attempts === 1 ? '' : 's'}, last: ${i.lastError ?? 'no answer'}` : ''}</p></li>
            ))}
          </ul>
          {kind === 'report' && <p className="cmp-note"><strong>Responders cannot see {waiting.length === 1 ? 'this report' : 'these reports'} yet.</strong> If anyone is in danger, call 112 now.</p>}
          <button type="button" className="cmp-btn" disabled={busy} onClick={() => void retry()}><RefreshCw size={16} aria-hidden="true" /> {busy ? 'Trying…' : 'Try sending now'}</button>
        </>
      )}
      {refused.map((i) => (
        <div key={i.id} className="cmp-error" role="alert">
          <strong>Not accepted: {i.label}</strong> <span>{i.lastError}</span>
          <button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => outbox.dismiss(i.id)}><X size={14} aria-hidden="true" /> Dismiss</button>
        </div>
      ))}
      {recent.map((s) => (
        <p key={s.id} className="cmp-muted">Sent at {time(s.sentAt)} (written {time(s.createdAt)}): {s.label}{typeof s.result.reportId === 'string' ? `, report ${s.result.reportId}` : ''}{s.result.replayed === true ? ' (it had already arrived; not duplicated)' : ''}</p>
      ))}
    </section>
  )
}

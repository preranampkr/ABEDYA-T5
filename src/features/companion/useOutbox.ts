import { useCallback, useEffect, useReducer, useState } from 'react'
import { outbox, type OutboxAudience, type OutboxItem, type PreparedWrite } from './outbox'
import type { CompanionSource } from './source'

const audienceOf = (source: CompanionSource): OutboxAudience => (source.audience === 'public' ? 'public' : 'account')

/** True when the browser reports no network. (A false "online" is handled by the send failing.) */
export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false

/** The outbox for this screen's session: queue a write, send waiting ones when the connection returns. */
export function useOutbox(source: CompanionSource) {
  const [, refresh] = useReducer((x: number) => x + 1, 0)
  const [offline, setOffline] = useState(isOffline())
  const [now, setNow] = useState(0)
  const audience = audienceOf(source)
  const available = Boolean(source.prepare && source.sendPrepared)
  const flush = useCallback(async () => {
    if (!source.sendPrepared) return null
    return outbox.flush((item) => source.sendPrepared!(item), (item) => item.audience === audience)
  }, [source, audience])

  useEffect(() => outbox.subscribe(() => { setNow(Date.now()); refresh() }), [])
  useEffect(() => {
    const tickNow = () => setNow(Date.now())
    const first = window.setTimeout(tickNow, 0)
    const timer = window.setInterval(tickNow, 60_000)
    return () => { window.clearTimeout(first); window.clearInterval(timer) }
  }, [])
  useEffect(() => {
    if (!available) return
    const online = () => { setOffline(false); void flush() }
    const gone = () => setOffline(true)
    window.addEventListener('online', online)
    window.addEventListener('offline', gone)
    void flush()
    const timer = window.setInterval(() => { if (outbox.list().some((i) => i.state === 'waiting' && i.audience === audience)) void flush() }, 20_000)
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', gone); window.clearInterval(timer) }
  }, [available, flush, audience])

  return {
    available,
    offline,
    items: outbox.list().filter((i) => i.audience === audience),
    /** Sent in the last 30 minutes. */
    recentlySent: outbox.sent().filter((x) => now - Date.parse(x.sentAt) < 30 * 60_000),
    queue: (write: PreparedWrite, label: string): OutboxItem => outbox.add(write, audience, label),
    flush,
  }
}
export type OutboxState = ReturnType<typeof useOutbox>

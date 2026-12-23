// Offline outbox: writes made without a connection wait on the device and are sent, in order,
// when the connection returns. Each item keeps the Idempotency-Key of its first attempt, so a
// request that reached the server just before the signal dropped is replayed, never duplicated.
// Nothing here ever says "sent" until the server has answered.

export type OutboxKind = 'report' | 'field_update'
export type OutboxAudience = 'public' | 'account'

export interface PreparedWrite {
  kind: OutboxKind
  /** The exact request body (POST /api/companion). */
  body: Record<string, unknown>
  /** Idempotency-Key, fixed when the write was first attempted. */
  key: string
}

export interface OutboxItem extends PreparedWrite {
  id: string
  audience: OutboxAudience
  /** Short description for the screen, e.g. "SOS: water entering the house". */
  label: string
  createdAt: string
  attempts: number
  state: 'waiting' | 'refused'
  lastAttemptAt: string | null
  lastError: string | null
}

export type SendOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; retry: boolean; message: string }

export interface SentRecord { id: string; kind: OutboxKind; label: string; createdAt: string; sentAt: string; result: Record<string, unknown> }

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const STORE = 'abhedya.outbox.v1'
const SENT = 'abhedya.outbox.sent.v1'

/** How a server answer is treated: network trouble and server faults wait; any other refusal is shown. */
export function classify(status: number, body: Record<string, unknown>): SendOutcome {
  if (status >= 200 && status < 300) return { ok: true, result: body }
  const message = String(body.error ?? `HTTP ${status}`)
  if (status === 0 || status === 401 || status === 408 || status === 429 || status >= 500) return { ok: false, retry: true, message }
  return { ok: false, retry: false, message }
}

export function createOutbox(storage: StorageLike | null, now: () => Date = () => new Date()) {
  const listeners = new Set<() => void>()
  let memory: OutboxItem[] = []
  let sentMemory: SentRecord[] = []
  let flushing: Promise<{ sent: number; refused: number; waiting: number }> | null = null

  const read = <T,>(key: string, fallback: T[]): T[] => {
    if (!storage) return fallback
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? '[]')
      return Array.isArray(parsed) ? parsed as T[] : fallback
    } catch {
      return fallback
    }
  }
  const write = (key: string, value: unknown[]) => {
    try { storage?.setItem(key, JSON.stringify(value)) } catch { /* storage full or blocked: memory still holds it this session */ }
  }
  const items = () => (storage ? read<OutboxItem>(STORE, memory) : memory)
  const save = (next: OutboxItem[]) => {
    memory = next
    write(STORE, next)
    listeners.forEach((l) => l())
  }

  return {
    list: (): OutboxItem[] => items(),
    sent: (): SentRecord[] => (storage ? read<SentRecord>(SENT, sentMemory) : sentMemory),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(write: PreparedWrite, audience: OutboxAudience, label: string): OutboxItem {
      const existing = items().find((i) => i.key === write.key)
      if (existing) return existing // the same write queued twice is one item
      const item: OutboxItem = { ...write, id: `out-${write.key}`, audience, label, createdAt: now().toISOString(), attempts: 0, state: 'waiting', lastAttemptAt: null, lastError: null }
      save([...items(), item])
      return item
    },
    /** Drops a refused item once the person has seen it. Waiting items cannot be dropped here. */
    dismiss(id: string) {
      save(items().filter((i) => !(i.id === id && i.state === 'refused')))
    },
    /** Sends waiting items oldest first. Stops at the first one that must wait, so order is kept. */
    flush(send: (item: OutboxItem) => Promise<SendOutcome>, include: (item: OutboxItem) => boolean = () => true): Promise<{ sent: number; refused: number; waiting: number }> {
      if (flushing) return flushing
      flushing = (async () => {
        let sent = 0
        let refused = 0
        for (const item of items().filter((i) => i.state === 'waiting' && include(i))) {
          let outcome: SendOutcome
          try {
            outcome = await send(item)
          } catch (error) {
            outcome = { ok: false, retry: true, message: error instanceof Error ? error.message : String(error) }
          }
          const at = now().toISOString()
          if (outcome.ok) {
            sent++
            save(items().filter((i) => i.id !== item.id))
            const record: SentRecord = { id: item.id, kind: item.kind, label: item.label, createdAt: item.createdAt, sentAt: at, result: outcome.result }
            sentMemory = [record, ...(storage ? read<SentRecord>(SENT, sentMemory) : sentMemory)].slice(0, 20)
            write(SENT, sentMemory)
            listeners.forEach((l) => l())
            continue
          }
          const patch = { attempts: item.attempts + 1, lastAttemptAt: at, lastError: outcome.message }
          if (!outcome.retry) {
            refused++
            save(items().map((i) => (i.id === item.id ? { ...i, ...patch, state: 'refused' as const } : i)))
            continue
          }
          save(items().map((i) => (i.id === item.id ? { ...i, ...patch } : i)))
          break
        }
        return { sent, refused, waiting: items().filter((i) => i.state === 'waiting' && include(i)).length }
      })().finally(() => { flushing = null })
      return flushing
    },
  }
}
export type Outbox = ReturnType<typeof createOutbox>

/** The device's outbox (localStorage, so it survives closing the app). */
export const outbox = createOutbox(typeof window !== 'undefined' ? window.localStorage : null)

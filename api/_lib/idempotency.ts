import type { IncomingMessage, ServerResponse } from 'node:http'

const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,200}$/

export type IdempotencyKeyResult =
  | { ok: true; key: string }
  | { ok: false; code: 'idempotency_key_required' | 'invalid_idempotency_key'; message: string }

/**
 * Reads the Idempotency-Key header (the body's idempotencyKey is accepted as a
 * fallback for clients that cannot set headers). The key is required: a retry
 * with the same key and the same payload replays the first response; the same
 * key with a different payload is refused by the database with 409.
 */
export function readIdempotencyKey(req: IncomingMessage, body: Record<string, unknown>): IdempotencyKeyResult {
  const header = req.headers?.['idempotency-key']
  const raw = (Array.isArray(header) ? header[0] : header) ?? (typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined)
  if (raw === undefined || raw === '') {
    return { ok: false, code: 'idempotency_key_required', message: 'An Idempotency-Key header is required for this request.' }
  }
  const key = String(raw).trim()
  if (!KEY_PATTERN.test(key)) {
    return { ok: false, code: 'invalid_idempotency_key', message: 'The Idempotency-Key must be 8 to 200 letters, digits or . _ : - characters.' }
  }
  return { ok: true, key }
}

/** Marks a response as a replay of the first one, for clients and for the race check. */
export function markReplay(res: ServerResponse, replayed: boolean, requestHash?: unknown): void {
  res.setHeader('Idempotent-Replayed', replayed ? 'true' : 'false')
  if (typeof requestHash === 'string') res.setHeader('Idempotency-Payload-Hash', requestHash)
}

import { isLocalPreviewEnabled } from './localPreview.ts'
import { isSupabaseConfigured, supabase } from './supabase.ts'

export function isBackendConnected(): boolean {
  return isSupabaseConfigured && !isLocalPreviewEnabled()
}

export async function apiRequest<TResponse>(
  path: string,
  options: RequestInit = {},
): Promise<TResponse> {
  const headers = new Headers(options.headers)
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json')
  }

  if (supabase) {
    const { data } = await supabase.auth.getSession()
    const accessToken = data.session?.access_token
    if (accessToken) {
      headers.set('Authorization', `Bearer ${accessToken}`)
    }
  }

  const response = await fetch(path, {
    ...options,
    headers,
  })

  const text = await response.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = { error: text }
    }
  }

  if (!response.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Request to ${path} failed with HTTP ${response.status}`
    throw new Error(message)
  }

  return parsed as TResponse
}


// ---------------------------------------------------------------------------
// Idempotent mutations
// ---------------------------------------------------------------------------

const pendingKeys = new Map<string, string>()

/**
 * The Idempotency-Key for a request. An identical request (same signature) keeps its
 * key until it succeeds, so a double click or a retry after a dropped connection
 * replays the first result instead of acting twice. A changed request gets a new key.
 */
export function idempotencyKeyFor(signature: string): string {
  let key = pendingKeys.get(signature)
  if (!key) {
    key = `abh-${crypto.randomUUID()}`
    pendingKeys.set(signature, key)
  }
  return key
}

/** POSTs a mutation with its Idempotency-Key header; the key is released once the request succeeds. */
export async function idempotentPost<TResponse>(path: string, body: Record<string, unknown>, signature = JSON.stringify([path, body])): Promise<TResponse> {
  const key = idempotencyKeyFor(signature)
  const result = await apiRequest<TResponse>(path, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(body),
  })
  pendingKeys.delete(signature)
  return result
}

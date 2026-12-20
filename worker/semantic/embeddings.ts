// Optional local sentence-embedding model for NIRIKSHA (advisory only).
//
// Configuration (worker environment only):
//   NIRIKSHA_EMBEDDINGS_URL   e.g. http://127.0.0.1:8601 — must be this machine (localhost or
//                             127.0.0.1); anything else is refused so report text never leaves it.
// Contract: POST <url>/embed {"texts": [...]} -> {"model": "...", "revision": "...", "vectors": [[...], ...]}
//   (e.g. a small local service running crisistransformers/CT-M1-Complete-SE; not part of this repo yet).
//
// The similarity is advisory: it is recorded with NIRIKSHA's proposal as evidence and never changes
// the decision, which the database makes (and re-checks under locks) from location, time, category,
// specific shared details and contradictions. If the service is not configured, slow or broken,
// NIRIKSHA continues with the rules alone and says so.

export interface SemanticEvidence {
  available: boolean
  model?: string
  revision?: string
  similarities?: Array<{ reportId: string; cosine: number }>
  reason?: string
}

export interface EmbeddingsClient { embed(texts: string[]): Promise<{ model: string; revision: string; vectors: number[][] }> }

export function embeddingsClientFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, timeoutMs = 3000): EmbeddingsClient | null {
  const raw = (env.NIRIKSHA_EMBEDDINGS_URL ?? '').trim()
  if (!raw) return null
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null // inference stays on this machine
  return {
    async embed(texts) {
      const res = await fetchImpl(new URL('/embed', url), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ texts }), signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`embedding service HTTP ${res.status}`)
      const body = (await res.json()) as { model?: unknown; revision?: unknown; vectors?: unknown }
      if (typeof body.model !== 'string' || !Array.isArray(body.vectors) || body.vectors.length !== texts.length
          || !body.vectors.every((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x)))) {
        throw new Error('embedding service returned an invalid response')
      }
      return { model: body.model, revision: typeof body.revision === 'string' ? body.revision : 'unknown', vectors: body.vectors as number[][] }
    },
  }
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error('vector sizes differ')
  let dot = 0; let na = 0; let nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

/** Similarity of one report to each candidate; never throws (unavailable -> available: false with a reason). */
export async function semanticEvidence(client: EmbeddingsClient | null, text: string, candidates: Array<{ reportId: string; text: string }>): Promise<SemanticEvidence> {
  if (!client) return { available: false, reason: 'no local embedding model configured' }
  if (candidates.length === 0) return { available: false, reason: 'no candidate reports to compare' }
  try {
    const { model, revision, vectors } = await client.embed([text, ...candidates.map((c) => c.text)])
    return { available: true, model, revision, similarities: candidates.map((c, i) => ({ reportId: c.reportId, cosine: Math.round(cosine(vectors[0], vectors[i + 1]) * 1000) / 1000 })) }
  } catch (error) {
    return { available: false, reason: `local model unavailable: ${error instanceof Error ? error.message : String(error)}` }
  }
}

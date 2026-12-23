// POST /api/worker/tick: one bounded worker run, called by the database's scheduler (pg_cron and
// pg_net), so the agents run without any machine of ours staying on. Requires the shared secret
// ABHEDYA_WORKER_TICK_SECRET as a bearer token; without that variable the endpoint is switched off.
// Body (optional): { "feeds": true } also refreshes the environmental feeds.
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getServerConfig, methodNotAllowed, readJsonBody, sendJson } from '../_lib/server.ts'
import { createSupabaseAgentDb } from '../../worker/db.ts'
import { templateComposer } from '../../worker/composer.ts'
import { tick } from '../../worker/tick.ts'

export function authorised(header: string | undefined, secret: string): boolean {
  if (secret.length < 32 || !header?.startsWith('Bearer ')) return false
  const given = Buffer.from(header.slice(7))
  const expected = Buffer.from(secret)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST'])
  const secret = (process.env.ABHEDYA_WORKER_TICK_SECRET || '').trim()
  if (!secret) return sendJson(res, 503, { error: 'The hosted worker is not enabled on this deployment.' })
  if (!authorised(req.headers.authorization, secret)) return sendJson(res, 401, { error: 'Unauthorised.' })
  const { supabaseUrl, serviceRoleKey } = getServerConfig()
  if (!supabaseUrl || !serviceRoleKey) return sendJson(res, 503, { error: 'The database is not configured.' })
  let feeds = false
  try {
    feeds = (await readJsonBody<{ feeds?: unknown }>(req)).feeds === true
  } catch {
    /* empty or invalid body: a plain tick */
  }
  try {
    const result = await tick({
      db: createSupabaseAgentDb(supabaseUrl, serviceRoleKey),
      // Templates only: the hosted worker never calls a paid model.
      composer: templateComposer,
      worker: `vercel-${(process.env.VERCEL_ENV || 'local').slice(0, 12)}`,
      budgetMs: 40_000,
      feeds,
      trace: (record) => console.log(JSON.stringify({ kind: 'task', ...record })),
    })
    console.log(JSON.stringify({ kind: 'tick', ...result }))
    sendJson(res, 200, { ok: true, ...result })
  } catch (error) {
    // Unfinished tasks keep their lease and return to the queue when it ends.
    console.error(JSON.stringify({ kind: 'tick_error', error: error instanceof Error ? error.message : String(error) }))
    sendJson(res, 500, { ok: false, error: 'The run stopped early; unfinished tasks return to the queue.' })
  }
}

// ABHEDYA agent worker: runs NIRIKSHA, TATPAR, RAKSHA and SANDESH against the
// event queue. Usage (server-side only; never expose the service role key):
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node worker/main.ts
// Options:
//   ABHEDYA_WORKER_ID             worker name in leases and heartbeats (default: host-pid)
//   ABHEDYA_POLL_MS               queue poll interval (default 2000)
//   ABHEDYA_NIRIKSHA_FEED_MINUTES live Open-Meteo observation interval; 0 disables (default 15)
//   ABHEDYA_SANDESH_LLM=claude    let Claude rephrase SANDESH messages (validated; template fallback)
import { hostname } from 'node:os'
import { createClaudeComposer, templateComposer } from './composer.ts'
import { createSupabaseAgentDb } from './db.ts'
import { recordOpenMeteoObservation } from './feeds/openMeteo.ts'
import { runCycle } from './runtime.ts'

const url = process.env.SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.')
  process.exit(2)
}

const db = createSupabaseAgentDb(url, key)
const worker = process.env.ABHEDYA_WORKER_ID || `${hostname()}-${process.pid}`
const pollMs = Math.max(500, Number(process.env.ABHEDYA_POLL_MS ?? 2000))
const feedMinutes = Number(process.env.ABHEDYA_NIRIKSHA_FEED_MINUTES ?? 15)
const composer = process.env.ABHEDYA_SANDESH_LLM === 'claude' ? createClaudeComposer() : templateComposer
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`)

let stopping = false
process.on('SIGINT', () => (stopping = true))
process.on('SIGTERM', () => (stopping = true))

log(`worker ${worker} started; SANDESH composer: ${composer === templateComposer ? 'template' : 'claude'}`)
let nextFeedAt = feedMinutes > 0 ? Date.now() : Number.POSITIVE_INFINITY

while (!stopping) {
  try {
    if (Date.now() >= nextFeedAt) {
      nextFeedAt = Date.now() + feedMinutes * 60_000
      const observationId = await recordOpenMeteoObservation(db)
      log(`NIRIKSHA recorded live observation ${observationId}`)
    }
    const cycle = await runCycle({ db, composer, worker, log })
    if (cycle.claimed > 0) log(`cycle: ${cycle.claimed} claimed, ${cycle.succeeded} done, ${cycle.failed} failed`)
  } catch (error) {
    log(`cycle error: ${error instanceof Error ? error.message : String(error)}`)
  }
  await new Promise((resolve) => setTimeout(resolve, pollMs))
}
log('worker stopped')

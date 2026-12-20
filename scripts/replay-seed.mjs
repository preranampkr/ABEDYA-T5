// Seeds the deterministic Udupi flood replay into a STAGING database, in its own
// simulation run. It is visible in the operations workspace only in Replay or QA
// mode (?mode=replay), never in live screens or KPIs.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... ABHEDYA_SIM_OWNER_ID=<staging test account uuid> \
//   ABHEDYA_ALLOW_SIMULATION=staging node scripts/replay-seed.mjs
//
// It only creates records. The agents act on them when a worker runs; starting
// the worker is a separate, deliberate step.
import { createSupabaseAgentDb } from '../worker/db.ts'
import { seedUdupiFloodReplay } from '../worker/scenarios.ts'

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ABHEDYA_SIM_OWNER_ID, ABHEDYA_ALLOW_SIMULATION } = process.env
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ABHEDYA_SIM_OWNER_ID) {
  console.error('SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and ABHEDYA_SIM_OWNER_ID are required.')
  process.exit(2)
}
if (ABHEDYA_ALLOW_SIMULATION !== 'staging') {
  console.error('Set ABHEDYA_ALLOW_SIMULATION=staging to confirm this is the staging project.')
  process.exit(2)
}

const replay = await seedUdupiFloodReplay(createSupabaseAgentDb(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY), ABHEDYA_SIM_OWNER_ID)
console.log(`Replay run ${replay.runId}`)
for (const [key, id] of Object.entries(replay.reportsByKey)) console.log(`  report ${key}: ${id}`)
for (const [key, id] of Object.entries(replay.unitsByKey)) console.log(`  unit ${key}: ${id}`)

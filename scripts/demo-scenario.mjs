// Runs the simulated Brahmavar flood against a STAGING database and lets the
// four agents act on it, printing the chain of events and decisions.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... ABHEDYA_SIM_OWNER_ID=<staging test account uuid> \
//     node scripts/demo-scenario.mjs
//
// Everything created is tagged with a simulation run id and labelled
// [SIMULATED] / [SIM]. The database refuses to mix it with real records.
// Refuses to run unless ABHEDYA_ALLOW_SIMULATION=staging is set, as a guard
// against pointing it at production by accident.
import { createSupabaseAgentDb } from '../worker/db.ts'
import { seedBrahmavarFlood } from '../worker/scenarios.ts'
import { runCycle } from '../worker/runtime.ts'
import { templateComposer } from '../worker/composer.ts'

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ABHEDYA_SIM_OWNER_ID, ABHEDYA_ALLOW_SIMULATION } = process.env
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ABHEDYA_SIM_OWNER_ID) {
  console.error('SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and ABHEDYA_SIM_OWNER_ID are required.')
  process.exit(2)
}
if (ABHEDYA_ALLOW_SIMULATION !== 'staging') {
  console.error('Set ABHEDYA_ALLOW_SIMULATION=staging to confirm this is the staging project.')
  process.exit(2)
}

const db = createSupabaseAgentDb(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const scenario = await seedBrahmavarFlood(db, ABHEDYA_SIM_OWNER_ID)
console.log(`Simulation run ${scenario.runId}`)
console.log(`  units: ${scenario.units.join(', ')}`)
console.log(`  incidents: ${scenario.incidents.join(', ')}`)
console.log(`  observations: ${scenario.observations.join(', ')}`)

const log = (line) => console.log(`  ${line}`)
for (let cycle = 1; cycle <= 30; cycle++) {
  const result = await runCycle({ db, composer: templateComposer, worker: 'demo-scenario', log })
  if (result.claimed === 0) break
}

for (const incident of scenario.incidents) {
  const context = await db.rpc('agent_incident_context', { p_report_id: incident })
  console.log(
    `${incident}: status ${context.report.status}, ${context.report.verificationStatus}, ` +
      `priority ${context.assessment?.priority ?? 'n/a'}, unit ${context.activeOrder?.unitName ?? 'none'}`,
  )
}
console.log('Simulated results only. They do not show readiness for real-world autonomous dispatch.')
console.log(`End the run when finished: select public.sim_end_run('${scenario.runId}');`)

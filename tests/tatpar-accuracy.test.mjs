// TATPAR triage accuracy on labelled reports (tests/fixtures/tatpar-cases.mjs), measured through the
// real path (tests/support/tatparAccuracy.mjs).
//
// Under-triage (a result below the case's floor) is the dangerous error. Cases the rules miss today
// are listed in tests/fixtures/tatpar-baseline.json, and the test fails if any OTHER case falls below
// its floor. It is a ratchet: a change may remove cases from the baseline, never add one. Everything
// else (over-triage, exact agreement) is measured and printed.
//
// Set ABHEDYA_TATPAR_OUT=<file> to also write the results as JSON.
// Set ABHEDYA_TATPAR_WRITE_BASELINE=1 to rewrite the baseline from this run (only when a change has
// removed cases from it, and the diff is reviewed).
import test, { after, before } from 'node:test'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { setupAccuracy, runAccuracy } from './support/tatparAccuracy.mjs'
import { CASES } from './fixtures/tatpar-cases.mjs'

let t
before(async () => { t = await createTestDb(); await setupAccuracy(t) })
after(async () => t?.db.close())

test('TATPAR triage accuracy on labelled reports', async () => {
  await runAccuracy(t, CASES, new URL('./fixtures/tatpar-baseline.json', import.meta.url), process.env.ABHEDYA_TATPAR_OUT)
})

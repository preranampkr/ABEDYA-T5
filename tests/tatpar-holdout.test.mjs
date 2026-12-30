// TATPAR triage accuracy on the held-out cases (tests/fixtures/tatpar-holdout.mjs), measured through the
// real path (tests/support/tatparAccuracy.mjs).
//
// Under-triage (a result below the case's floor) is the dangerous error. Cases the rules miss today
// are listed in tests/fixtures/tatpar-holdout-baseline.json, and the test fails if any OTHER case falls below
// its floor. It is a ratchet: a change may remove cases from the baseline, never add one. Everything
// else (over-triage, exact agreement) is measured and printed.
//
// The cases were written before any rule was run on them (see the fixture). Set ABHEDYA_TATPAR_HOLDOUT_OUT=<file> to also write the results as JSON.
// Set ABHEDYA_TATPAR_WRITE_BASELINE=1 to rewrite the baseline from this run (only when a change has
// removed cases from it, and the diff is reviewed).
import test, { after, before } from 'node:test'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { setupAccuracy, runAccuracy } from './support/tatparAccuracy.mjs'
import { CASES } from './fixtures/tatpar-holdout.mjs'

let t
before(async () => { t = await createTestDb(); await setupAccuracy(t) })
after(async () => t?.db.close())

test('TATPAR triage accuracy on held-out reports', async () => {
  await runAccuracy(t, CASES, new URL('./fixtures/tatpar-holdout-baseline.json', import.meta.url), process.env.ABHEDYA_TATPAR_HOLDOUT_OUT)
})

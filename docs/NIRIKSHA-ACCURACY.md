# NIRIKSHA accuracy test

How well NIRIKSHA tells duplicate reports, different emergencies and contradictions apart, measured on
47 labelled pairs of citizen reports.

- Test: [`tests/niriksha-accuracy.test.mjs`](../tests/niriksha-accuracy.test.mjs), part of `npm test`.
- Data: [`tests/fixtures/niriksha-pairs.mjs`](../tests/fixtures/niriksha-pairs.mjs). Short, informal
  reports with landmarks, Kannada words (devasthana, shaale, santhe, kere, sethuve) and spelling variants.
- Path: the real one. Each report is submitted with `ops_submit_report`, then the worker runs the
  agents exactly as in the hosted demo, with every migration applied. Nothing is mocked.

## Results

| Truth | Pairs | Result |
|---|---|---|
| **Same emergency** | 27 | **20 joined automatically**, 7 sent to a person, **0 missed** |
| **Different emergency** | 14 | **0 wrongly joined**, 5 kept separate, 9 sent to a person for an extra check |
| **Contradiction** ("everyone is safe" against people trapped) | 6 | **All 6 sent to a person and named as a contradiction**, 0 joined |

**Wrong joins: 0 of 20 pairs that must never be joined.** That is the number that matters most: a wrong
join can hide a second family that needs rescue.

### Why some duplicates go to a person (7)

On purpose. NIRIKSHA joins reports on its own only on strong evidence. These lacked it:

| Pair | Why a person decides |
|---|---|
| No GPS on one report, or on both (21, 22, 24) | Without coordinates, the place cannot be confirmed precisely |
| GPS 2.5 km off (23) | Too far apart to be sure |
| Very different words (25) | No specific detail in common |
| Different problem type (26, 27) | "Waterlogging" then "Medical", or "Flooding" then "Shelter": never joined automatically |

### Extra checks (9 of 14 different emergencies)

This is the price of zero wrong joins. Two emergencies on the same street within minutes are sent to
a person to compare rather than ignored. The officer sees both reports side by side and answers
"Different incidents" in one click. Both stay separate incidents throughout, so no rescue is
delayed.

## Rules the test enforces

The test fails if either of these is ever broken:

1. A different emergency or a contradicting report is never joined automatically.
2. Every contradiction reaches a person, with the conflicting details stated.

## What the test found

Building the test found one real gap. A contradiction between two reports **without GPS** ("all are
safe" against six trapped) reached a person, but was not labelled as a contradiction. The fix is
`supabase/migrations/20270108000200_niriksha_review_conflicts.sql`: life-safety conflicts are now
checked for every review, not only for would-be joins.

## Limits

- 47 pairs, written by the team. They are realistic but not real reports, and not an independent
  benchmark.
- Rules only. The optional sentence-embedding model (`worker/semantic`) was not used.
- All reports are in English with Kannada words. Reports written fully in Kannada script are not covered.

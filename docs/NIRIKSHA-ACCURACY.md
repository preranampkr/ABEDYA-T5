# NIRIKSHA accuracy test

How well NIRIKSHA tells duplicate reports, different emergencies and contradictions apart, measured on
60 labelled pairs of citizen reports (47 original pairs, plus 13 added with the Phase 1 fingerprint).

- Test: [`tests/niriksha-accuracy.test.mjs`](../tests/niriksha-accuracy.test.mjs), part of `npm test`.
- Data: [`tests/fixtures/niriksha-pairs.mjs`](../tests/fixtures/niriksha-pairs.mjs). Short, informal
  reports with landmarks, Kannada words (devasthana, shaale, santhe, kere, sethuve) and spelling variants.
- Path: the real one. Each report is submitted with `ops_submit_report`, then the worker runs the
  agents exactly as in the hosted demo, with every migration applied. Nothing is mocked.

## Phase 1: situation fingerprint (supabase/migrations/20270110000100_niriksha_fingerprint.sql)

Each report now gets a fingerprint read from its text: people (head count, alone, family or house names,
children, elderly, pregnant, disabled), the stage of the situation (water rising, trapped, higher up,
being moved, safe) and a stated start time. Two reports are compared on place, time, people, stage,
needs and text; each says agrees, compatible, conflicts or unknown. These checks can only make a result
more careful: they never link anything the earlier rules would not link.

| 60 pairs | Before | After |
|---|---|---|
| Wrong joins (different emergency or contradiction joined) | **3** | **0** |
| Duplicates joined automatically / sent to a person / missed | 26 / 7 / 0 | 26 / 7 / 0 |
| Different emergencies: a question to the officer / only shown as possibly related | 7 / 4 | 5 / 9 |
| Contradictions sent to a person | 8 of 8 | 8 of 8 |

The three wrong joins, found by the new pairs before any rule was written: "family of five" against
"old man alone" at one temple tank (54), "thirty students" against "mother and baby" (56), and "Kamath
family" against "Shetty family" (57; a name at the start of a sentence was skipped by the name guard).

Kept on purpose: a changed number alone ("3 trapped", then "12 trapped") still links, and different
family names go to a person, not only shown, because a name can be a landmark ("the Kamath house").
The 7 duplicates sent to a person are unchanged: they lack GPS or have a different problem type.

## Results (the original 47 pairs, before Phase 1)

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

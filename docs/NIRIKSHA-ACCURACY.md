# NIRIKSHA accuracy test

How well NIRIKSHA tells duplicate reports, different emergencies and contradictions apart, measured on
68 labelled pairs of citizen reports (47 original pairs, 13 added with the Phase 1 fingerprint and 8
with Phase 2 place, the last at real Udupi coordinates).

- Test: [`tests/niriksha-accuracy.test.mjs`](../tests/niriksha-accuracy.test.mjs), part of `npm test`.
- Data: [`tests/fixtures/niriksha-pairs.mjs`](../tests/fixtures/niriksha-pairs.mjs). Short, informal
  reports with landmarks, Kannada words (devasthana, shaale, santhe, kere, sethuve) and spelling variants.
- Path: the real one. Each report is submitted with `ops_submit_report`, then the worker runs the
  agents exactly as in the hosted demo, with every migration applied. Nothing is mocked.

## Phase 2: place (supabase/migrations/20270112000100_niriksha_place.sql)

Place is now more than one straight-line distance:

- **GPS accuracy.** Reports store the accuracy the phone measured (`location_accuracy_m`, device fixes
  only). A join that rests on a fix worse than 500 m goes to a person.
- **Rivers.** If the line between two reports crosses a river an odd number of times, they are on
  opposite banks. Without a bridge within 300 m of the crossing, a join goes to a person. Canals and
  streams are not counted.
- **Named places.** Villages and landmarks the text names are matched with spelling tolerance
  (Brahmavar = Brahamavara). Different villages named, with no GPS, are shown as possibly related
  instead of asked. A named place more than 3 km from the report's own GPS sends a join to a person
  ("GPS and description disagree").

The rivers, bridges and places come from OpenStreetMap: 231 waterways, 624 bridges and 1,254 named
places in Udupi district, downloaded once with `scripts/osm-import.mjs` into
[`data/osm/udupi.json`](../data/osm/udupi.json) and loaded by
`20270112000200_niriksha_osm_udupi.sql`. Nothing is looked up while the system runs. Data (c)
OpenStreetMap contributors, ODbL 1.0.

| 68 pairs | Phase 1 only | With Phase 2 |
|---|---|---|
| Wrong joins | **2** | **0** |
| Duplicates joined automatically / sent to a person / missed | 30 / 8 / 0 | 28 / 10 / 0 |
| Different emergencies: a question / only shown | 6 / 9 | 7 / 10 |
| Contradictions sent to a person | 8 of 8 | 8 of 8 |

The two wrong joins are the new opposite-bank pairs (61 Suvarna, 62 Udyavara): same words, 600 m
apart, no bridge. The first 60 pairs give the same result with and without Phase 2.

Two duplicates now go to a person instead of joining on their own, on purpose: one join rested on a
1.5 km GPS fix (66), and in the other the phones were in Udupi while the message was about Manipal
(67). A bus reported from both ends of the Varahi bridge still joins (63).

## Phase 3: learning from officer decisions (supabase/migrations/20270114000100_niriksha_decision_labels.sql)

The 68 pairs above are fixed. Officers' decisions are a second, growing set: each confirm (same),
reject (different) and unlink (different; a wrong join if NIRIKSHA linked it) is stored with the
scores and dimensions at that moment. Before an administrator applies a proposed threshold, measure
it on the 68 pairs too:

```
ABHEDYA_ACCURACY_THRESHOLDS='{"link_max_km":1.5}' node --test tests/niriksha-accuracy.test.mjs
```

Both rules are still asserted. Example, measured 29 December 2026: with `link_max_km` 1.5 the 68
pairs still had no wrong join.

On staging (29 December 2026) there were 21 decided reviews and 5 undone links, made by the team while testing:
far below the 50 live decisions a proposal needs. Nothing has been proposed or changed.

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
- Place (Phase 2): the river check uses the straight line between two reports and OpenStreetMap's
  coverage, which misses some small rivers; a missing river means no conflict is found, never a false
  one. GPS shows where the phone is, not always where the emergency is. Accuracy is what the phone reports.

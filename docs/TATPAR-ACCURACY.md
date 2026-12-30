# TATPAR triage accuracy

`tests/tatpar-accuracy.test.mjs` measures TATPAR's priority on 60 labelled reports
(`tests/fixtures/tatpar-cases.mjs`) through the real path. Each case is submitted with
`ops_submit_report`, and the worker runs the agents as in the hosted demo. Field cases go through a
real dispatch, a responder's claim and `ops_field_update`. Risk cases record an observed river
reading that NIRIKSHA turns into a risk. The result is the stored assessment.

```
node --test tests/tatpar-accuracy.test.mjs
ABHEDYA_TATPAR_OUT=results.json node --test tests/tatpar-accuracy.test.mjs
node --test tests/tatpar-holdout.test.mjs          # the held-out cases (see below)
```

## The rubric

The labels are this project's judgement under the rubric below. They were written before running
TATPAR on them. They are **not real-world ground truth**, and every case is synthetic.

| Level | Meaning |
|---|---|
| critical | A threat to life now: trapped with water rising or at chest level or above; a collapse with people inside; unconscious, not breathing or bleeding heavily; live wires in water with people present; someone in the water |
| high | A threat to life likely within hours, or vulnerable people stranded (elderly, infants, disabled, pregnant, sick, on dialysis or oxygen); a serious injury; access cut off with people who need rescue |
| medium | Help is needed but no threat to life is stated: shelter, food, water, transport, a home flooded with everyone safe, a minor injury |
| low | Property only, information, an observation |

Each case also has:

- a **floor**: the lowest acceptable level, one below expected;
- a **life** flag.

**Under-triage** means a result below the floor. It is the dangerous error, and life-at-risk cases
are counted separately. **Over-triage** means a result above expected. It wastes response
capacity, but it is the safer error.

## The ratchet

Cases under-triaged today are listed in `tests/fixtures/tatpar-baseline.json`. The test fails if any
**other** case falls below its floor, so a change can only shrink the list. When a change removes
cases from it, run the test with `ABHEDYA_TATPAR_WRITE_BASELINE=1` and review the diff. Never add an
id to make the test pass.

## Results: medha-rules-v4, 29 December 2026

| 60 cases | Count |
|---|---|
| Correct level | 21 |
| Below expected but at or above the floor | 16 |
| **Under-triage** (below the floor) | **15**, all with life at risk |
| Over-triage (above expected) | 8 |
| Result equals the reporter's own urgency | 29 (the labels agree with the reporter in 21) |

Expected level (rows) against TATPAR's level (columns):

| | low | medium | high | critical |
|---|---|---|---|---|
| **low** (8) | 6 | 1 | 1 | 0 |
| **medium** (12) | 4 | 5 | 2 | 1 |
| **high** (19) | 5 | 6 | 5 | 3 |
| **critical** (21) | 3 | 7 | 6 | 5 |

By group:

| Group | Cases | Correct | Under | Over |
|---|---|---|---|---|
| Clear cases | 12 | 10 | 0 | 1 |
| Danger reported with low or medium urgency | 10 | 1 | 5 | 0 |
| Head count | 6 | 1 | 0 | 0 |
| Danger in words only | 8 | 2 | 5 | 0 |
| Mixed Kannada–English | 6 | 1 | 4 | 0 |
| Over-reported | 6 | 1 | 0 | 5 |
| Linked and field reports | 6 | 3 | 1 | 1 |
| Environmental risk nearby | 4 | 1 | 0 | 0 |
| Waiting a long time | 2 | 1 | 0 | 1 |

What the results show:

- **The reporter's urgency carries too much weight.**
  - It is 1 to 8 points of the 15 needed for critical.
  - Five of the ten danger-with-low-urgency cases are under-triaged: a child in the river (#14),
    live wires with people in the water (#15), three people under a collapsed roof (#17), a newborn
    (#20), a man on failing oxygen (#22).
  - In the other direction, "water in my parking area" with critical urgency is rated high (#43).
- **Many life threats in words are not recognised.**
  - People in the water (#31), not breathing (#34), buried in a landslide (#30), a woman in labour
    (#36) and insulin running out (#32) add no or few points.
  - The text rules know trapped, injured, vulnerable, access, collapse, wires and water depth only.
- **Kannada is not read.** Four of the five life-threat cases in mixed Kannada–English or Kannada
  script are under-triaged (#37, #38, #39, #41).
- **Head count does not matter.** 1, 5 and 40 people trapped all score 14, high (#23–#25).
- **Combinations do not count.** Trapped with water at chest level, reported with low urgency, is
  high instead of critical (#13). No set of facts sets a minimum level on its own.
- **A linked report can only add its points, not lift the level.** A vague report linked to one
  saying "six trapped, water rising" stays medium (#49).
- **Environmental risk changes nothing.** Severe river risk nearby, as designed today (#55, #56).

## Results: medha-rules-v5 (life-safety floors), 30 December 2026

`supabase/migrations/20270115000100_tatpar_life_safety_floors.sql` makes four changes:

- **Floors.** Facts set a minimum level whatever the points, and every floor is quoted in a
  "Life-safety floor" factor. A floor can only raise a level.
  - **critical**: trapped with dangerous or rising water; someone in the water or swept away;
    buried, or a collapse with people inside; unconscious, not breathing or bleeding heavily; live
    wires in water with people present.
  - **high**: trapped; vulnerable people who need help; a serious injury; labour; dependence on
    dialysis, oxygen or insulin; access cut off with people who need help.
- **Language.** English, transliterated Kannada and Kannada-script phrases.
- **Linked reports.** A floor from a linked report in the same incident applies, naming that report.
- **Points.** Reporter urgency weighs less (8/5/3/1 becomes 4/3/2/1), so medium now starts at 5
  points instead of 6. Points for people trapped grow with the number (1: +5, 5: +7, 20 or more: +9).

| 60 cases | v4 | v5 |
|---|---|---|
| Correct level | 21 | **50** |
| Below expected but at or above the floor | 16 | 6 |
| **Under-triage** | **15** (all life at risk) | **0** |
| Over-triage | 8 | 4 |
| Result equals the reporter's own urgency | 29 | 19 |

Expected level (rows) against TATPAR v5's level (columns):

| | low | medium | high | critical |
|---|---|---|---|---|
| **low** (8) | 7 | 1 | 0 | 0 |
| **medium** (12) | 4 | 7 | 1 | 0 |
| **high** (19) | 0 | 2 | 15 | 2 |
| **critical** (21) | 0 | 0 | 0 | 21 |

The cases v5 rates lower than v4 (#6, #43, #44, #45, #46, #48) were all over-triaged under v4, and
each moved toward its expected level. No case got worse. The baseline file is now empty.

Still not right:

- **Over-triage (4).** "Water in my parking area" with critical urgency is medium (#43). A minor cut
  with an injury number entered is high (#48). An elderly man with chest pain whose team is blocked
  (#53), and a stranded family with a sick child (#59), are critical instead of high.
- **Below expected (6).**
  - 200 people needing shelter is medium (#27).
  - Severe river risk does not count yet; that is Phase 3 (#55).
  - Four medium cases score low: #9, #35, #40 and #57.

**Overfitting.** These 60 cases were used to find the problems and to check the fixes. Two changes
were made after seeing results:

- the medium threshold, matched to the lower urgency weight;
- two pattern bugs: "kochkondu", and "he" matching inside "the".

So the v5 numbers are an optimistic estimate. A second set of cases, written without looking at
the rules, would give a fairer one. Phrase look-alikes are tested separately in
`tests/tatpar-floors.test.mjs`: "trapped in traffic", "oxygen cylinder delivered", "bridge washed
away" with no person, and "we are all safe".

## Held-out cases (30 December 2026)

The 60 cases above were used to find and fix problems, so their results are optimistic.
`tests/fixtures/tatpar-holdout.mjs` holds a second set of 31 cases:

- Written with the same rubric before any rules were run on them. No label has been changed since.
- Its own ratchet: `tests/fixtures/tatpar-holdout-baseline.json`.
- It covers every group, plus 8 environment cases: risk near and far, old readings, model estimates,
  a report without GPS, safe households and place-only reports.

**medha-rules-v5 on the held-out cases** is the fair estimate of v5:

| 31 held-out cases | v5 |
|---|---|
| Correct level | 22 |
| Below expected but at or above the floor | 5 |
| **Under-triage** | **4**, all with life at risk |
| Over-triage | 0 |

The four under-triaged cases:

- **#113** "My father had a stroke last night", with the road to the hospital under water: low.
  "Stroke" is not in v5's list of serious illnesses.
- **#115** "Makkalu holeyalli biddiddare", children fell into the river: low.
- **#116** "Ajji obbare mane alli iddare … Neeru olage bartide", grandmother alone with water
  coming in: low.
- **#118** "ಮನೆ ಕುಸಿದಿದೆ, ಒಳಗೆ ಇಬ್ಬರು ಇದ್ದಾರೆ", house collapsed with two inside: medium.

On the main set, v5's Kannada patterns caught every case, but they match the exact phrasings in that
set and miss new wording: 0 of 4 Kannada held-out cases were correct. That is the overfitting the
main-set caveat warned about. These four cases are not fixed in Phase 3, because fixing them by
looking at the held-out set would spoil it as a fair test. They need a broader approach (a Kannada
word list written from outside these cases), measured on a new held-out set.

## Results: medha-rules-v6 (environmental risk), 30 December 2026

`supabase/migrations/20270116000100_tatpar_environment_risk.sql`. When NIRIKSHA has scored an
**observed** river or rain reading high or severe, the worst such reading becomes one explained
factor if it is:

- within 5 km of the report's GPS;
- assessed in the last 6 hours;
- from the same dataset.

What the factor does:

- **Points.** Severe +3, high +2.
- **Floor.** Severe risk sets a floor of high when people asked for evacuation or rescue, or are
  trapped.
- **Not counted** for a report about a place only, or one that says everyone is safe. The factor is
  still shown, with the reason.
- **Context only, 0 points:** model estimates (never above moderate), and observed risk in the
  district when the report has no GPS. The latter asks the officer to confirm where the people are.
- **Limits.** It never lowers a priority and never dispatches.
- **Reassessment.** When such a reading is recorded, TATPAR proposes reassessing the open reports
  within 5 km whose priority would change, nearest first, at most 20 per reading.

| | Main set v5 | Main set v6 | Held-out v5 | Held-out v6 |
|---|---|---|---|---|
| Correct | 50 | **51** | 22 | **23** |
| Under-triage | 0 | 0 | 4 | 4 |
| Over-triage | 4 | 4 | 0 | 0 |

- **What changed:** only #55 and #124, families at the river under severe observed risk, both
  medium to high.
- **What did not move:** far (#125), old (#126), model-estimate (#127), "we are all safe" (#128),
  place-only (#58, #129) and no-GPS (#131) readings. Their behaviour is also asserted in
  `tests/tatpar-environment.test.mjs`.

**Independence.** The held-out environment cases were written together with this rule's plan, so
they are less independent than the other held-out groups. The rule's thresholds (5 km, 6 hours,
+3/+2) were set in the plan before either set was run.

## Limits

- 60 synthetic cases, labelled by the people building the system, under one rubric.
- English and transliterated Kannada written by a non-native speaker. Cases #37–#42 should be
  checked by a native speaker.
- The test measures the level only, not the order within a level.

# TATPAR triage accuracy

`tests/tatpar-accuracy.test.mjs` measures TATPAR's priority on 60 labelled reports
(`tests/fixtures/tatpar-cases.mjs`) through the real path. Each case is submitted with
`ops_submit_report`, and the worker runs the agents as in the hosted demo. Field cases go through a
real dispatch, a responder's claim and `ops_field_update`. Risk cases record an observed river
reading that NIRIKSHA turns into a risk. The result is the stored assessment.

```
node --test tests/tatpar-accuracy.test.mjs
ABHEDYA_TATPAR_OUT=results.json node --test tests/tatpar-accuracy.test.mjs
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

## Limits

- 60 synthetic cases, labelled by the people building the system, under one rubric.
- English and transliterated Kannada written by a non-native speaker. Cases #37–#42 should be
  checked by a native speaker.
- The test measures the level only, not the order within a level.

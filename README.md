# ABHEDYA

[![CI](https://github.com/preranampkr/ABEDYA-T5/actions/workflows/ci.yml/badge.svg?branch=feat%2Fautonomous-agents)](https://github.com/preranampkr/ABEDYA-T5/actions/workflows/ci.yml)

**A flood-response platform where four AI agents sort the chaos and people make the calls.**

**Live demo:** [Command centre](https://abedya-t5-git-feat-autonomous-agents-beta-aeda.vercel.app/ops) (officer sign-in required) · [Citizen app](https://abedya-t5-git-feat-autonomous-agents-beta-aeda.vercel.app/). This runs on a staging database with simulated incidents, not real emergencies.

In a flood, a control room is flooded too: with repeated reports, stories that change as the water
rises, messages that contradict each other, and places that suddenly go silent. ABHEDYA's agents group duplicate reports, score
urgency with reasons you can read, propose the right rescue team and keep citizens informed. Anything
that cannot be undone, such as sending a team or a public alert, waits for a person.

Built for Udupi district, Karnataka. Free and open-source data only.

## Built during the hackathon

The repository is older than the hackathon, and the commit history shows exactly what came before.

| | When | What |
|---|---|---|
| **Before** | 31 Oct to 12 Nov 2026 (27 commits) | The first prototype: citizen and helper app screens, SOS beacon and live map, relief camps, report storage, a first incident review screen (SENA), Supabase setup, Vercel API. No agents. |
| **During** | 18 to 23 Dec 2026 (72 commits, including merges) | Everything this README describes: the four agents (NIRIKSHA, TATPAR, RAKSHA, SANDESH), the orchestrator and executor with approval gates, transactional dispatch, incident consolidation and contradictions, clarification and check-in questions, quiet areas, earned autonomy, the Command Centre, the citizen app's offline queue, the 329 automated tests, the accuracy and busy-hour scale tests, and the demo. |

**A note on migration file names.** Most files in `supabase/migrations` have dates such as
`20270109...` in their names. Those are ordering numbers, not the day the file was written: each new
migration had to sort after the last one. The 5 files named `202611...` belong to the prototype
(November). The other 42 were all written between 18 and 23 December 2026, as their commit dates
show. Applied migrations are never renamed, because the database records them
by name.

## What it does

| Problem in a real flood | What ABHEDYA does |
|---|---|
| Ten neighbours report the same house | **NIRIKSHA** joins them into one incident, but only on strong evidence: same place (GPS within 1 km), same type, close in time, and at least two specific details in common. Weaker matches go to a person. |
| A caller's story changes ("3 trapped" becomes "8 trapped") | The new report is added, never overwritten. The incident shows exactly what changed, and **TATPAR** re-scores it. |
| Someone says "everyone is safe" while others report people trapped | Never merged automatically. Marked as a contradiction for a person to decide. One message can never cancel a rescue. **NIRIKSHA asks instead of guessing:** both reporters get one in-app question ("Are people still trapped there right now?"), and their answers appear beside the comparison for the officer. |
| A caller picks a different problem type as things get worse | Same place, same details, different type: sent to a person to compare, never linked automatically. |
| A place that was reporting goes silent while its road is flooded | **Quiet areas.** NIRIKSHA flags an area only when it had 2 or more reports, then nothing for 60 minutes, an incident there is still open, the last report did not say everyone is safe, and risk is nearby or a road is blocked. Silence alone never flags. The flag says what is known and what is not; **TATPAR** rates how much it matters to find out; **RAKSHA** suggests a team for a check (review only, nothing is dispatched); **SANDESH** drafts an in-app "Are you safe?" that goes out only after a person approves. Answers and new reports mark the area heard from. An administrator can change the 60-minute wait (5 to 240 minutes, audited). |
| Who needs help first? | **TATPAR** scores every incident with a list of points (people trapped, injuries, elderly, depth of water...). No black box. |
| Which team should go? | **RAKSHA** ranks free teams by skills, then distance, and proposes one. A person approves. If priority rises later, it proposes a review and teams that could reinforce. |
| People need to know what is happening | **SANDESH** sends in-app updates built only from verified facts. It never claims a message was delivered when it was only queued. |
| No mobile signal | The citizen app saves reports on the phone and sends them when signal returns, never twice. |

## Humans stay in charge

| Done by the agents on their own | Always needs a person |
|---|---|
| Recording risk from weather and river data | Confirming a report is genuine |
| Joining clear duplicates | Sending or reassigning a rescue team |
| Scoring priority | Public alerts |
| Citizen updates from verified facts | Replacing a report, merging a disputed match, reinforcement |
| Flagging an area that went quiet, and rating it | Asking an area "Are you safe?"; a team to check a quiet area |

**Earned autonomy.** The Orchestrator page counts how often officers agreed with each kind of agent
proposal. After 20 decisions with 95% agreement it suggests one step more independence (always ask,
then approve first, then run alone); below 80% after 10 decisions it suggests a stricter mode. A
person makes every change. Sending a team, a public alert and confirming a report are never
suggested, however good the record. Live work and drills count; staging test records do not.

The strictest of three settings always wins: the action's own policy, a global switch (shadow,
supervised or automatic) and whether the agent is enabled. Every decision is recorded with its
reasons, and the final checks (team still free, no mixing of simulated and real data) are made in the
database, not trusted to the agent.

## How it works

```
Citizen app ──► report ──► database event ──► orchestrator ──► task queue
                                                                   │
        worker (hosted, every minute, or woken instantly) ◄────────┘
          └─ agent reads the facts and proposes an action
               └─ executor: policy, global switch, safety checks
                    ├─ executed            (routine, reversible)
                    ├─ awaiting approval   (a person decides in the Command Centre)
                    └─ escalated           (a check failed or the evidence was unclear)
                         └─ the change creates the next event, which wakes the next agent
```

- **Agents never write to the data directly.** They propose; the executor runs the same database
  functions a human operator uses, which re-check every rule.
- **Life-safety decisions use rules that can be checked and explained.** The optional language model
  (Claude, off by default: `ABHEDYA_SANDESH_LLM=claude`) only rewords SANDESH messages, is
  validated against the facts and falls back to a template. It never decides who gets rescued.
- **Environmental data** (NIRIKSHA): Open-Meteo weather and GloFAS river flow, Sentinel satellite
  passes (Copernicus, Element 84 Earth Search, NASA CMR). It is context for a person only: an
  unverified environmental alert never causes a dispatch.

Diagrams: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md). Full details: [docs/AGENTS.md](./docs/AGENTS.md) (agents, events, execution modes, matching rules,
reliability, simulation).

## Where to look

| Page | What it is |
|---|---|
| `/companion/victim` | Citizen report form (no account needed, works offline) |
| `/companion/live` | Signed-in citizen: reports, questions from NIRIKSHA (contradictions, "Are you safe?"), notifications |
| `/companion/responder` | Responder view: assigned job, field updates (blocked, on scene) |
| `/companion/practice/offline` | SETU: four simulated phones coordinating with no server ([docs/SETU.md](./docs/SETU.md)) |
| `/ops` | Command Centre: incidents, decisions waiting, teams, map |
| `/ops/niriksha` | Quiet areas, match reviews with the reporters' answers |
| `/ops/incidents/<id>` | One incident: reports, conflicts, TATPAR score, decision trace, timeline |
| `/ops/orchestrator` | Agent queue, execution policies, earned autonomy, audit trail |
| `/admin/agents` | Agent status and the global autonomy switch |

## Tested

- **329 automated tests** (`npm test`) against a real PostgreSQL engine (PGlite) with every
  migration applied: matching, contradictions, scoring, dispatch, approvals, access rules,
  offline replay, simulation isolation and the end-to-end agent workflow.
- **NIRIKSHA accuracy test** on 47 labelled report pairs, through the real submit-and-agents path:
  **0 wrong joins**, 20 of 27 duplicates joined automatically and the other 7 sent to a person, and
  all 6 contradictions sent to a person. See [docs/NIRIKSHA-ACCURACY.md](./docs/NIRIKSHA-ACCURACY.md).
- **Busy-hour scale test** (`tests/scale-district-hour.test.mjs`): 120 interleaved reports about 30
  emergencies, neighbours 0.8 to 1.6 km apart, only 8 teams. Result: 30 incidents, **0 wrong merges**,
  all 90 duplicates joined automatically, 20 reviews for the officer, no team ever given two active
  orders, every emergency without a team visible, no failed task, about 170 ms per report.
  It first found two real problems, both now fixed: different families' identical reports merged
  (now: different names are never merged on their own), and 232 reviews burying the officer.
- **Bugs found while filming the demo, now fixed and tested:** a dismissed report's match review
  stayed in the officer's queue, and unlinking an already-closed report opened a new incident
  (`tests/close-stale-reviews.test.mjs`).
- **Known flaky test:** "a change undone within the same transaction emits nothing"
  (`tests/niriksha-priority.test.mjs`) failed once in three full parallel runs; it passes on its own.
  Not yet explained.
- **Concurrency tests** (`npm run test:concurrency`) need a full PostgreSQL server (`TEST_PG_URL`) and
  are skipped without one.
- `npm run verify` runs the type check, lint, build and tests together. GitHub Actions runs lint,
  build and every test on each push ([.github/workflows/ci.yml](./.github/workflows/ci.yml)).

## Run it

```sh
npm install
cp .env.example .env.local   # set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
npm run dev
```

The worker runs separately with server-only credentials (`SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`): `node worker/main.ts`. Never put a service-role key in the frontend
or in a `VITE_` variable. Database changes are in `supabase/migrations/` and are applied only with
approval; see [supabase/STAGING.md](./supabase/STAGING.md).

## Stack

React 19, TypeScript, Vite, Tailwind CSS v4, Supabase (PostgreSQL, row-level security, cron),
Vercel serverless functions, Node worker.

| Folder | Contents |
|---|---|
| `src/features/companion` | Citizen and responder app |
| `src/features/ops` | Command Centre |
| `worker/agents` | NIRIKSHA, TATPAR, RAKSHA, SANDESH |
| `packages/` | Shared contracts, environment data, RAKSHA ranking rules |
| `api/` | Serverless endpoints |
| `supabase/migrations` | Database schema, rules and the executor |
| `tests/` | Automated tests |

## Honest limits

- Matching uses rules by default. An optional local sentence-embedding model can add advice
  (`worker/semantic`) but is not configured in the hosted demo.
- Reports from the public app are labelled "identity unverified". Phone verification by SMS is not
  used.
- Demo data runs on a staging project. It is not connected to any official alert system.
- Quiet areas are tested with scenarios we wrote, not with real flood data. Environmental risk is
  coarse (about 11 rain points for the district) and distances are straight lines, not road routes.
- Name rules read capitalised Latin script; Kannada names are not detected yet.

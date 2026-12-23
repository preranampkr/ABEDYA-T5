# ABHEDYA architecture

How a flood report becomes a rescue, which part decides what, and where a person is always in the
loop. The diagrams render on GitHub. Detailed rules: [AGENTS.md](./AGENTS.md). Matching accuracy:
[NIRIKSHA-ACCURACY.md](./NIRIKSHA-ACCURACY.md).

## 1. System at a glance

```mermaid
flowchart LR
  subgraph People
    C[Citizen app<br/>report, notifications,<br/>questions]
    R[Responder app<br/>claim, field updates]
    O[Duty officer<br/>Command Centre /ops]
  end
  subgraph Vercel
    API[api/ functions<br/>auth, idempotency keys,<br/>rate limits]
    W[Hosted worker<br/>every minute, or woken]
  end
  subgraph Supabase["Supabase PostgreSQL (row security on every table)"]
    D[(Reports, incidents,<br/>units, orders)]
    E[(Events → routes → tasks)]
    X[Executor<br/>agent_propose_action]
    A[(Actions, audit,<br/>decision trace)]
  end
  ENV[Open-Meteo, GloFAS,<br/>Sentinel passes] --> W
  C --> API --> D
  R --> API
  O -->|approve / reject / edit| X
  D -->|triggers| E --> W
  W -->|proposals only| X
  X -->|same functions people use| D
  X --> A
  D -->|in-app only, no SMS| C
```

- **Agents never write data.** They return proposals. The executor checks policy, the global cap and
  guards, then calls the same database functions a person would, which re-check every invariant.
- **Every table has row security** (checked: no public table without it). Browsers hold only the public key; the service key lives on the
  server. A citizen sees only their own reports, notifications and questions.

## 2. The agents and their handoffs

```mermaid
sequenceDiagram
  autonumber
  participant Cit as Citizen
  participant N as NIRIKSHA<br/>(matching)
  participant T as TATPAR<br/>(triage)
  participant P as Duty officer
  participant K as RAKSHA<br/>(dispatch)
  participant S as SANDESH<br/>(messages)
  Cit->>N: report (GPS, category, people trapped, text)
  N->>N: link to an incident, open a new one,<br/>or hold for a person (review / contradiction)
  opt contradiction on a life-safety fact
    N->>Cit: in-app question to both reporters
    Cit-->>P: answers shown beside the comparison
  end
  N->>T: incident changed
  T->>T: score (rules medha-rules-v4) → priority
  T->>P: verify incident? (supervised)
  P-->>T: approve
  T->>K: incident verified
  K->>K: rank teams: distance, skills, load, contention
  K->>P: send team X? (supervised, ranked with reasons)
  P-->>K: approve (may change the team)
  K->>S: order created
  S->>Cit: "A team is on the way" (from database facts)
```

Each arrow is a database event. Events carry the incident as `correlation_id` and the causing action
as `causation_action_id`, which is how the decision trace on every incident page is built.

### When a place goes quiet

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker tick
  participant N as NIRIKSHA
  participant T as TATPAR
  participant K as RAKSHA
  participant S as SANDESH
  participant P as Duty officer
  participant Cit as Earlier reporters
  W->>N: scan: 2+ reports, then silence ≥ wait,<br/>incident open, last report not "all safe",<br/>risk nearby or road blocked
  N->>N: flag (automatic): known, not known, clears when
  N->>T: area.quiet
  T->>T: significance from head count, risk, access, time
  T->>K: area.assessed
  T->>S: area.assessed
  K->>P: team for a check (escalation: review only)
  S->>P: "Are you safe?" draft (supervised)
  P-->>S: approve
  S->>Cit: in-app question
  Cit-->>P: answer marks the area heard from
```

Silence alone never flags, and nothing here dispatches a team. A new report from the area also marks
it heard from; a person closes the flag with a reason.

## 3. Who decides: the approval gate

```mermaid
stateDiagram-v2
  [*] --> proposed: agent proposal
  proposed --> escalated: a guard failed or<br/>could not be checked
  proposed --> shadowed: cap = shadow,<br/>or agent paused
  proposed --> executed: policy automatic<br/>(routine, reversible)
  proposed --> awaiting_approval: policy supervised<br/>(consequential)
  awaiting_approval --> executed: person approves<br/>(runs as that person)
  awaiting_approval --> rejected: person rejects (reason recorded)
  executed --> failed: final check refused<br/>(e.g. team taken meanwhile)
  escalated --> [*]
  executed --> [*]
  rejected --> [*]
```

The strictest of three settings wins: the action's policy, the global cap (`shadow`, `supervised`,
`automatic`) and whether the agent is enabled. Sending a team, a public alert and confirming a report
are consequential: they always wait for a person. The **earned autonomy** panel suggests a step up
or down from how often people agreed, but only a person changes a policy, and consequential actions
are never suggested for more independence.

## 4. How NIRIKSHA decides whether two reports are one emergency

```mermaid
flowchart TD
  S[New report vs. each open incident nearby] --> B{Different simulation,<br/>> 72 h, > 5 km?}
  B -- yes --> X[Separate]
  B -- no --> H{Life-safety contradiction?<br/>0 vs some trapped,<br/>'all safe' vs trapped}
  H -- yes --> RV[Review by a person<br/>+ ask both reporters]
  H -- no --> L{Score ≥ 0.75, place+time ≥ 0.55,<br/>GPS ≤ 1 km, ≥ 2 specific words,<br/>one candidate incident}
  L -- no --> R2{Score ≥ 0.5?}
  R2 -- no --> X
  R2 -- yes --> F{> 1 km and naming<br/>different places?}
  F -- yes --> PR[Possibly related<br/>shown, no decision]
  F -- no --> RV
  L -- yes --> NM{Both name someone or somewhere,<br/>and no name shared?}
  NM -- yes --> RV
  NM -- no --> J[Joined automatically]
```

NIRIKSHA merges on its own only on strong, unambiguous evidence. Every
rule can only hold a pair back for a person; none can force a merge.

## 5. Isolation: live, test and simulation never mix

```mermaid
flowchart LR
  L[Live reports] --- LV[Live board]
  T[Staging test accounts] --- QA[QA view]
  SIM[Simulation runs<br/>replay, what-if] --- RP[Replay view]
  LV -.never.- RP
```

- Every report, incident, order and action carries a dataset. The database refuses to link, assign
  or dispatch across datasets (`dataset_mismatch`, `different_simulation_scope`).
- A live screen cannot dispatch a simulated unit or a test record. The Command Centre header always
  shows which dataset is on screen.

## 6. Reliability

- **Idempotency:** events, tasks and actions have unique keys; a retried request returns the first
  result. Citizen reports carry an idempotency key, so an offline phone that retries never
  duplicates a report.
- **Leases and retries:** a crashed worker's task is taken over when its lease expires; failures back
  off (5 s, 10 s, 20 s ...) and end as a visible `task.dead` event.
- **One active order per team and per incident** is a unique index, not a convention. The busy-hour
  scale test approves every proposal for 30 emergencies with 8 teams and checks that no team is ever
  double-booked.
- **Worker heartbeat:** the header shows the worker's last heartbeat. A stale heartbeat never claims
  automatic mode.

## 7. Where language models are, and are not

| Part | Uses an LLM? |
|---|---|
| Matching, contradictions, triage score, team ranking, approvals | No. Rules that can be read and tested. |
| Questions to reporters | No. Fixed wording. |
| SANDESH message wording | Optional (`ABHEDYA_SANDESH_LLM=claude`, off in the demo). The rewrite must keep every fact and add no number, or the template is used. |

## 8. Code map

| Path | What |
|---|---|
| `supabase/migrations/` | Schema, row security, executor, agent rules (forward-only) |
| `worker/` | Agent runtime: claims tasks, calls agents, posts proposals |
| `packages/` | Shared contracts and rules (`raksha-rules`, `contracts`) |
| `api/` | Vercel functions: companion app, worker endpoint |
| `src/features/ops/` | Command Centre and agent pages |
| `src/features/companion/` | Citizen and responder app (offline outbox) |
| `tests/` | PGlite tests with every migration applied; accuracy and scale tests |

# ABHEDYA autonomous agents

ABHEDYA runs **four autonomous agents** under **one central orchestrator**.
SANKET (citizen reporting) and PUNARJEEV (relief and rehabilitation) are
modules, not agents.

| Agent | Name | Responsibility | Consumes | Proposes |
|---|---|---|---|---|
| NIRIKSHA | निरीक्षा | Incident intelligence: watches environmental data and raises risk events | `observation.recorded` | `niriksha.record_risk` |
| TATPAR | तत्पर | Triage and assessment: sets the authoritative priority and verifies incidents | `incident.reported`, `incident.assessed` | `tatpar.assess_incident`, `tatpar.verify_incident` |
| RAKSHA | रक्षा | Resource allocation and dispatch | `incident.verified` | `raksha.dispatch_unit` |
| SANDESH | संदेश | Communication and alerts, built only from verified facts | `incident.assessed`, `dispatch.*`, `risk.assessed` | `sandesh.citizen_update`, `sandesh.public_alert` |

Former names: NIRIKSHA was DRISHTI, TATPAR was MEDHA, RAKSHA was SENA, SANDESH
was VANI. The rename only changes what users see. Database tables (`medha_*`,
`sena_*`), API routes (`/api/sena`) and URLs (`/helper/medha`, `/helper/sena`)
keep their old names, so existing data, links and integrations still work.

## How work flows

```
domain change (RPC / core function)
   └─ AFTER trigger ─► agent_events ─► agent_routes (orchestrator) ─► agent_tasks
                                                                        │
      worker claims task (lease, SKIP LOCKED) ◄─────────────────────────┘
        └─ agent reads facts (agent_*_context RPCs) and returns proposals
             └─ validateProposal (packages/contracts)
                  └─ agent_propose_action  ← the executor: policy, cap, guards
                       ├─ shadowed            (recorded only)
                       ├─ awaiting_approval   (a human decides)
                       ├─ escalated           (a guard failed or was uncertain)
                       └─ executed            (runs the same core function humans use)
                              └─ domain change ─► next event ─► next agent
```

Agents never write domain tables. Every change goes through `agent_propose_action`,
which records an `agent_actions` row, applies the execution policy and the
deterministic guards, and then calls the existing authoritative core function
(`medha_assess_core`, `medha_review_core`, `sena_commit_assignment_core`, ...).
These functions re-check every invariant, including row locks, unit
availability and the rule that simulated and real records never mix.

## Execution modes

Policies are in `execution_policies` and are applied **only** in the executor,
not inside agents. The strictest of these three wins:

1. the action's policy (`mode_real` or `mode_simulated`, picked by the target's
   simulation tag),
2. the global cap in `autonomy_controls` (an emergency override: `shadow`
   stops all autonomous execution at once),
3. `agent_registry.enabled` (a paused agent runs in shadow).

A guard that fails or cannot be evaluated (for example, an unknown distance)
**escalates** the decision, whatever the mode.

| Action | Real | Simulated | Guards |
|---|---|---|---|
| `niriksha.record_risk` | automatic | automatic | observation age ≤ 180 min, valid level and score |
| `tatpar.assess_incident` | automatic | automatic | incident exists and is open |
| `tatpar.verify_incident` | supervised | automatic | assessment exists, confidence ≥ 0.6 |
| `raksha.dispatch_unit` | supervised | automatic | verified, no active order, unit available, same simulation scope, ≤ 80 km, capability match |
| `sandesh.citizen_update` | automatic | automatic | ≤ 600 chars, names the incident, cites events |
| `sandesh.public_alert` | supervised (admin) | automatic | risk ≥ high, names the district, cites events |

Admins change these with `set_execution_policy`, `set_autonomy_cap` and
`set_agent_enabled`. Every change is audited. Approvals go through
`agent_decide_action`, which runs the action **as the approving person**. The
person may change only `unitId`, `priority`, `missionBrief` or `body`.

## LLM use

The LLM never authorizes anything. Only SANDESH uses one, and only when
`ABHEDYA_SANDESH_LLM=claude` is set. It may rephrase a template that was built
from database facts. The rewrite is used only if it keeps every required fact
and adds no new numbers; otherwise the template is used. The model is
`claude-opus-5-5`, called through `@anthropic-ai/sdk`. Credentials: on a
developer machine, `ant auth login` or `ANTHROPIC_API_KEY`; on a server, a key
in the host's secret store.

## Reliability

- **Idempotency.** Events have unique keys, tasks are unique per (agent, event),
  and actions have unique keys. A retried proposal returns the first result.
- **Retries.** Leases expire and other workers take the task over. Failures back
  off exponentially (5 s, 10 s, 20 s, ...). After `max_attempts` a task is
  marked dead and a `task.dead` event is emitted.
- **Traceability.** Every event carries the incident (or observation) as
  `correlation_id`. Events caused by an agent action carry that action's id as
  `causation_action_id`.

## Simulation

`sim_start_run`, `sim_create_unit`, `sim_create_incident`, `sim_field_update`
and `sim_end_run` are service-role only. Simulated records carry
`simulation_run_id` and are labelled `[SIMULATED]` or `[SIM]`; SANDESH prefixes
its messages with `[SIMULATION]`. Dispatch refuses any mix of simulated and
real records with `simulation_mismatch`, even for a human.

**Results from simulations validate decision logic only. They are not evidence
that the system is ready for real-world autonomous dispatch.** The intended
progression is:

1. shadow mode plus simulated incidents,
2. supervised execution for consequential real actions,
3. bounded automatic execution, once the relevant policies and tests pass.

## Running

```sh
# Worker (server-side only; never ship the service role key to a browser)
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node worker/main.ts

# Simulated demo against STAGING
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... ABHEDYA_SIM_OWNER_ID=<test account> \
  ABHEDYA_ALLOW_SIMULATION=staging node scripts/demo-scenario.mjs
```

The dashboard is at `/helper/agents`. Helpers see the agents and the decisions
waiting for them, and can approve or reject. Admins can also change the cap,
pause agents and start the simulated flood.

## Files

- `supabase/migrations/20261220000200_autonomy_core.sql`: actor kinds, simulation tagging, core functions
- `supabase/migrations/20261220000300_autonomy_runtime.sql`: registry, policies, events, routes, tasks, actions, executor, simulation
- `packages/contracts/index.ts`: agent, event and action contracts, plus proposal validation
- `worker/`: runtime, the four agents, composer, live Open-Meteo feed, scenario
- `api/agents/index.ts`: dashboard API
- `src/features/agents/`: dashboard
- `tests/autonomy-runtime.test.mjs`: end-to-end tests against the real migrations

# ABHEDYA autonomous agents

ABHEDYA runs **four autonomous agents** under **one central orchestrator**.
SANKET (citizen reporting) and PUNARJEEV (relief and rehabilitation) are
modules, not agents.

| Agent | Name | Responsibility | Consumes | Proposes |
|---|---|---|---|---|
| NIRIKSHA | निरीक्षा | Incident intelligence: watches environmental data, raises risk events and consolidates duplicate reports into incidents | `observation.recorded`, `incident.reported`, `incident.primary_review_needed` | `niriksha.record_risk`, `niriksha.consolidate_report`, `niriksha.replace_primary` |
| TATPAR | तत्पर | Triage and assessment: sets the authoritative priority of every report and verifies each incident's primary report | `incident.consolidated`, `incident.assessed`, `incident.primary_changed`, `field.reported`, `area.quiet`, `risk.assessed` | `tatpar.assess_incident`, `tatpar.verify_incident`, `tatpar.review_incident_priority` |
| RAKSHA | रक्षा | Resource allocation and dispatch, one response per incident | `incident.verified`, `incident.priority_changed` | `raksha.dispatch_unit`, `raksha.review_response` |
| SANDESH | संदेश | Communication and alerts, built only from verified facts | `incident.assessed`, `incident.consolidated`, `incident.primary_changed`, `dispatch.*`, `risk.assessed` | `sandesh.citizen_update`, `sandesh.public_alert` |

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

## Incident consolidation (NIRIKSHA)

Duplicate citizen reports are grouped into consolidated incidents (`niriksha_incidents`,
`INC-0001`). Reports are never edited; membership (`niriksha_incident_reports`) is
append-only history. A report has at most one active membership, and an incident
has exactly one active primary report (partial unique indexes plus a deferred
commit-time check). Assessment, verification and dispatch stay keyed on report
ids; only the primary is verified and dispatched, and existing dispatch orders are
never rewritten (`niriksha_dispatch_links` records which incident an order belongs to).

- **Matching** (`niriksha_score_pair`): distance, category, time and specific-word
  overlap (generic emergency words do not count). A report is linked automatically only
  when the total is at least 0.75, the non-text evidence alone is at least 0.55, both
  reports have coordinates no more than 1 km apart, and exactly one incident matches.
  Anything weaker becomes its own incident plus a candidate for a helper
  (`niriksha_confirm_match` / `niriksha_reject_match`). Thresholds live in the
  `niriksha.consolidate_report` policy guards.
- **Fingerprint and dimensions** (`niriksha_fingerprint`, `niriksha_compare_dimensions`): each report's
  text is read into people, stage, stated time and needs (derived data in `niriksha_report_fingerprints`,
  append-only; the report is never changed). After the rules above (`niriksha_score_pair_v1`), a people
  or stage conflict turns a would-be link into a review; one person alone against three or more, or a
  family against a group four times larger, is shown as possibly related without asking, unless the
  reports contradict each other on a life-safety fact. A would-be link is also compared with the whole
  incident (`niriksha_incident_profile`), so it cannot join through one similar report. No new links.
- **Place** (`niriksha_compare_place`, after `niriksha_score_pair_v2`): GPS accuracy stored with the
  report, rivers between two reports and named places in their text, from OpenStreetMap reference
  tables (`niriksha_osm_*`, staff read only; data (c) OpenStreetMap contributors, ODbL). Opposite banks
  with no bridge nearby, a fix worse than 500 m, or a named place far from the report's own GPS turns a
  would-be link into a review; different villages named without GPS are shown as possibly related.
  No live lookups, and no new links.
- **Learning from officers** (`niriksha_decision_labels`, Phase 3): every confirm, reject and unlink
  by a person is kept, append-only, as a labelled pair with what NIRIKSHA saw then. Reviews the
  system closed and automatic links nobody undid are not labels. `niriksha_calibration_report` shows
  how officers decided by band and dimension pattern (a rate only with 20+ decisions; live, test and
  simulated kept apart). `niriksha_threshold_proposal` replays one-threshold changes against live
  labels and proposes one only with 50+ live decisions and no new wrong join; it never applies it.
  An administrator applies it with `niriksha_set_threshold` (reason, audited, refused if the labels
  do not support it).
- **TATPAR life-safety floors** (`medha_life_floor`, from `medha-rules-v5`): facts that threaten life set a
  minimum priority whatever the points (critical: trapped with rising water, in the water, buried,
  not breathing, live wires with people; high: vulnerable people who need help, serious injury,
  labour, dependence on dialysis, oxygen or insulin, access cut off). Quoted, in English and
  Kannada; a floor from a linked report applies, naming it. A floor only raises; people can still
  override. Measured on 60 labelled cases (`docs/TATPAR-ACCURACY.md`).
- **TATPAR environmental risk** (`medha-rules-v6`): an observed high or severe river or rain reading
  within 5 km and 6 hours (same dataset) adds one quoted factor (severe +3, high +2). Severe risk
  with people asking for evacuation or rescue sets a floor of high. It is not counted for
  place-only reports or households that say they are safe. Model estimates, and readings for
  reports without GPS, are context with 0 points. On `risk.assessed`, TATPAR proposes reassessing
  nearby open reports whose priority would change (at most 20, via `agent_reports_near_risk`). It
  never dispatches.
- **Contradictions**: a would-be link whose reports disagree on a life-safety fact (0 trapped against
  some trapped, or "everyone is safe" against people trapped) goes to review instead. Softer
  disagreements (counts, water depth, injuries, damage, urgency) are listed in the incident picture.
- **Asking the reporters** (`niriksha_clarifications`): when a match review contradicts its incident on a
  life-safety fact, every reporter named in the contradiction gets one fixed in-app question ("Are people
  still trapped there right now?": yes, no or not sure). Answers can change until a person decides the
  review, are audited, and appear in the officer's comparison. They never link, unlink, send, recall or
  cancel anything, and do not change any score. No language model, no SMS.
- **Different problem type**: never linked automatically. The same place (GPS within 1 km, or the
  same locality without GPS), within six hours and with two or more specific details in common, goes
  to review ("different problem type, but the same place").
- **Head counts** in the Command Centre show the largest figure any report states, not the sum:
  linked reports describe the same people.
- **Concurrency**: each consolidation takes advisory locks on its area (0.05° cells and its
  locality) and decides again under the locks; a stale plan fails and is re-planned.
- **Helpers** can unlink a wrongly linked report (`niriksha_unlink_report`), replace a primary
  (`niriksha_replace_primary`) and set an incident priority (`niriksha_set_incident_priority`).
  A disputed or withdrawn primary raises an escalated replacement decision; it is never
  replaced automatically.
- **Priority**: an incident's priority is computed (incident override, else the highest
  member priority). Inputs only mark the incident; one comparison at commit emits at most
  one `incident.priority_changed` per transaction, and RAKSHA turns a rise above an active
  order into a human review.
- **SANDESH** sends each logical notification once (`sandesh_messages.logical_key` is unique)
  to every active member of the incident, and every message records its incident and source event.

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
| `niriksha.flag_quiet_area` | automatic | automatic | area still quiet, not already flagged (wait: guard `quiet_minutes`, set with `set_quiet_area_wait`, 5 to 240) |
| `tatpar.assess_quiet_area` | automatic | automatic | quiet area open, significance valid |
| `raksha.suggest_area_check` | escalation | escalation | quiet area open (review only, never dispatches) |
| `sandesh.area_checkin` | supervised | supervised | quiet area open, body length, cites facts |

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

# SENA dispatch integrity

Migration `20261218000100_sena_dispatch_integrity.sql` makes unit assignment transactional. Dispatches and reassignments run inside one PostgreSQL function call each: either every change commits or none does.

## Database invariants

| Invariant | Enforced by |
|---|---|
| A response unit has at most one active dispatch order. | Partial unique index `sena_dispatch_one_active_order_per_unit` |
| An incident has at most one active dispatch order. | Partial unique index `sena_dispatch_one_active_order_per_incident` |
| "Active" means any status except `resolved` and `reassigned`. | Both index predicates |
| Superseded orders are kept, never deleted or overwritten. | `sena_reassign_unit` sets `status = 'reassigned'` instead of replacing the row |
| A `reassigned` order names its replacement, release time and a reason of at least 10 characters. | Check `sena_dispatch_orders_reassignment_consistency`; FK `sena_dispatch_orders_superseded_by_fkey` (deferred to commit) |
| Only verified, user-submitted incidents that are not `resolved` or `closed` can be dispatched. | `sena_commit_assignment` |
| Dispatch orders are created only through the RPCs. | `insert` on `sena_dispatch_orders` revoked from `authenticated` |
| Every dispatch and reassignment writes an `audit_records` row in the same transaction. | Both RPCs |

Locks are always taken in the same order: the incident's `sanket_reports` row, then response units by ascending id. This serialises concurrent dispatches for one incident or one unit and avoids deadlocks between reassignments. If a concurrent claim still reaches the insert first, the unique index rejects it and the RPC returns `unit_unavailable` with all of its writes rolled back.

The existing `select` and `update` grants and every RLS policy are unchanged; stage updates and field logs still use them.

## RPC contract

All three functions (`sena_commit_assignment`, `sena_reassign_unit`, `sena_resolve_dispatch`) are `security definer`, owned by `postgres`, executable by `authenticated` only, and return `jsonb`. Rejections are returned, not raised, and happen before any write:

```json
{ "ok": false, "code": "unit_unavailable", "message": "Response unit is not available.", "details": { "unitId": "UNIT-NDRF-01", "unitStatus": "deployed", "assignedIncidentId": "SNK-0007" } }
```

Unexpected database errors are raised, which rolls back the whole call; supabase-js returns them in `error`.

### `sena_commit_assignment(p_incident_id text, p_unit_id text, p_priority text, p_mission_brief text)`

1. Requires an active `helper` or `admin` profile (`auth.uid()`).
2. Validates `p_priority` (`critical`, `high`, `medium`, `low`) and a mission brief of 1 to 2000 characters.
3. Locks the incident; it must be a verified user submission that is not resolved or closed, with no active order.
4. Locks the unit; it must be `available`, unassigned and not on any active order.
5. Inserts the order (`dispatched`, id `DSP-` plus 12 hex characters, first field-log entry), deploys the unit, advances the SANKET report to `in_progress` (see [SANKET lifecycle](#sanket-lifecycle)), and writes audit action `sena_unit_dispatched`.

The dispatcher's name (`assigned_by`) comes from their profile; a client-supplied label is ignored.

Success: `{ "ok": true, "order": <sena_dispatch_orders row>, "incidentStatus": "in_progress", "previousIncidentStatus": "<SANKET status before dispatch>" }`

Before migration `20261219000100`, `incidentStatus` was the status *before* dispatch and the report was advanced, if at all, by the API afterwards.

### `sena_reassign_unit(p_incident_id text, p_expected_order_id text, p_new_unit_id text, p_reason text, p_mission_brief text default null)`

1. Requires an active `helper` or `admin` profile.
2. `p_reason` (10 to 1000 characters) is the recorded approval; without it the call returns `approval_required`.
3. Locks the incident and its active order. `p_expected_order_id` must equal that order's id, so a reviewer cannot approve a change to a mission they have not seen (`stale_order`).
4. Locks both units in id order; the replacement must be available.
5. Marks the old order `reassigned` (with `released_at`, `superseded_by`, `reassignment_reason` and a field-log entry), releases the old unit, inserts the replacement order with the same priority (`dispatched`; brief defaults to the old one), deploys the new unit, and writes audit action `sena_unit_reassigned`.

Success: `{ "ok": true, "order": <new row>, "previousOrder": <superseded row> }`

The SANKET report is not touched; it stays `in_progress`.

### `sena_resolve_dispatch(p_incident_id text, p_note text default null, p_outcome jsonb default null, p_expected_order_id text default null)`

1. Requires an active `helper` or `admin` profile.
2. Validates `p_outcome` (an object; `rescuedCount` and `assistedCount` whole numbers ≥ 0; `notes` up to 1000 characters, defaulting to `p_note`).
3. Locks the incident and its active order (`no_active_dispatch` if none). If `p_expected_order_id` is given it must match (`stale_order`).
4. Marks the order `resolved` with its outcome and a field-log entry, releases the unit if it is still assigned to this incident, advances the SANKET report to `resolved`, and writes audit action `sena_dispatch_resolved`.

Success: `{ "ok": true, "order": <resolved row>, "incidentStatus": "resolved", "previousIncidentStatus": "in_progress" }`

### SANKET lifecycle

Migration `20261219000100_sena_sanket_lifecycle_sync.sql` makes the SANKET report move with SENA inside the same transaction, through the internal helper `sena_advance_sanket_report` (not executable by clients):

- The report walks the existing path one step at a time: `submitted → incoming → under_review → assigned → in_progress → resolved`. Each step is written to `sanket_report_status_history` with the dispatcher as actor, and the whole move to `audit_records` (`report_status_changed`, `via: "sena"`).
- A report already at or past the target is left alone. `closed` reports are never reopened.
- On reaching `assigned`, a report with no current assignee is assigned to the dispatcher. An existing assignee is kept.
- A verified incident plus a committed SENA order is treated as sufficient authority for these steps, so the dispatcher does not have to be the report's assigned helper, unlike `transition_sanket_report`.
- Any failure rolls back the order, the unit and the report together.

## RPC-only writes

Migration `20261220000100_sena_rpc_only_writes.sql` closes the last direct-write paths. `authenticated` keeps SELECT on `sena_response_units` and `sena_dispatch_orders` but loses UPDATE. The policies `sena_units_helper_write`, `sena_dispatches_helper_update` and the unused `sena_dispatches_helper_insert` are dropped.

Every SENA state change now goes through a locked, audited RPC:

- `sena_update_dispatch_stage(p_incident_id, p_stage, p_note default null, p_expected_order_id default null)`:
  - Accepts `pending_dispatch`, `dispatched`, `en_route`, `on_scene` and `operation_underway`.
  - Appends a field-log entry and writes audit `sena_dispatch_stage_changed`.
  - Backward moves are still allowed, as before.
- `sena_append_field_log(p_incident_id, p_text, p_expected_order_id default null)`:
  - Appends under a row lock, so concurrent entries are not lost.
  - Writes audit `sena_field_log_added`.

Both RPCs:

- refuse resolved orders with `order_closed` and stale ids with `stale_order`;
- use the caller's profile name as the author, ignoring the client's `by` / `updatedBy` labels.

`PATCH /api/sena` (non-resolved stages) and `POST { action: "log" }` call them; request and response shapes are unchanged.

## Error codes and HTTP responses

`/api/sena` returns errors as `{ "error": "<message>", "code": "<code>", "details": { … } }`.

| Code | HTTP | Meaning |
|---|---|---|
| `invalid_input` | 400 | Missing or invalid field, unknown action, or a stage the API does not accept |
| `invalid_body` | 400 | Body is not a JSON object |
| `approval_required` | 400 | Reassignment reason missing or out of range |
| `not_authenticated` | 401 | No authenticated user (the API also returns 401 before reaching the RPC) |
| `forbidden` | 403 | Not an active helper or admin, or database permission denied |
| `incident_not_found` | 404 | No user-submitted report with that id |
| `unit_not_found` | 404 | No response unit with that id |
| `no_active_dispatch` | 409 | Stage update, field log, resolve or reassignment with no current order |
| `incident_not_eligible` | 409 | Unverified, resolved or closed incident |
| `incident_already_dispatched` | 409 | Incident already has an active order; use a reassignment |
| `unit_unavailable` | 409 | Unit deployed, resting, or claimed by a concurrent request |
| `stale_order` | 409 | `expectedOrderId` is not the incident's current active order, or the order changed during a stage update |
| `order_closed` | 409 | Stage change requested on a resolved order |
| `invalid_database_response` | 502 | RPC returned an unexpected shape |
| `migration_required` | 503 | The RPC does not exist; the migration is not applied |
| `database_error` | 500 | Any other Supabase error, with its message |

### Warnings on success

Dispatch (`POST`, 201) and stage updates (`PATCH`, 200) still return `warnings: []` for client compatibility. Since migration `20261219000100` every follow-up step (SANKET status, unit release) runs inside the RPC transaction, so there are no partial successes left to warn about. The earlier codes `sanket_status_unchanged`, `sanket_sync_failed` and `unit_release_failed` are no longer produced.

## API changes (`api/sena/index.ts`)

- `POST { action: "dispatch", incidentId, unitId, priority, missionBrief }` calls `sena_commit_assignment`. It no longer upserts on `incident_id`, which replaced orders and left the previous unit deployed.
- `POST { action: "reassign", incidentId, expectedOrderId, newUnitId, reason, missionBrief? }` calls `sena_reassign_unit`.
- `GET` returns `dispatches` (current and resolved orders, newest first) and `reassignedDispatches` (superseded history). Each order now includes `releasedAt`, `supersededBy` and `reassignmentReason`.
- Field logs and stage updates target the incident's newest order that is not `reassigned`. `PATCH` rejects stage `reassigned`.
- `PATCH { status: "resolved", note?, outcome?, expectedOrderId? }` calls `sena_resolve_dispatch`. Other stages are refused on a resolved order (`order_closed`), and the update only applies while the order is still active.
- Dispatch and resolve responses include `incidentStatus`, the SANKET report's status after the call.
- The handler is built by `createSenaHandler(authenticate)` so tests can inject authentication; the default export is unchanged for Vercel.

## Reassignment workflow

1. The operator views the incident and its active order (`GET /api/sena`).
2. They choose an available replacement unit and write the reason for the change. Submitting is the human approval.
3. The client sends `action: "reassign"` with the order id it displayed as `expectedOrderId`.
4. If the order changed meanwhile (another reassignment, resolution), the call fails with `stale_order` and nothing changes. The operator reloads and decides again.
5. On success the old unit is available again, the new unit is deployed, the old order stays as history linked to the new one, and the audit log records who approved it and why.

There is no reassignment UI yet; the API and RPC are ready for one.

## Applying the migration to staging

Follow [STAGING.md](./STAGING.md) for linking and safety rules. Use a staging project only.

1. Confirm the linked project is staging and check history:

   ```sh
   npx supabase migration list --linked
   ```

   Migrations through `20261112000100_sena_punarjeev_backend.sql` must already be applied.

2. Run the preflight queries in the staging SQL Editor (read-only):

   ```sql
   -- Must return no rows, or the new per-unit index cannot be created.
   select unit_id, count(*) as active_orders
   from public.sena_dispatch_orders
   where status <> 'resolved'
   group by unit_id
   having count(*) > 1;

   -- Must list sena_dispatch_orders_status_check and sena_dispatch_orders_incident_id_key.
   select conname from pg_catalog.pg_constraint
   where conrelid = 'public.sena_dispatch_orders'::regclass;

   -- Informational: units whose status disagrees with active orders (from the old upsert bug).
   select u.id, u.status, u.assigned_incident_id
   from public.sena_response_units u
   where (u.status = 'deployed') <> exists (
     select 1 from public.sena_dispatch_orders o
     where o.unit_id = u.id and o.status <> 'resolved'
   );
   ```

   If the first query returns rows, stop. Resolving them changes data and needs a separate, reviewed decision; this migration deliberately changes no rows. Rows from the third query don't block the migration, but those units will be refused (or wrongly offered) until an operator corrects them.

3. Dry run, take a staging snapshot, then apply:

   ```sh
   npx supabase db push --linked --dry-run   # expect only 20261218000100_sena_dispatch_integrity.sql
   npx supabase db push --linked
   npx supabase migration list --linked
   ```

4. Verify in the SQL Editor:

   ```sql
   select proname from pg_catalog.pg_proc
   where proname in ('sena_commit_assignment', 'sena_reassign_unit');
   select indexname from pg_catalog.pg_indexes
   where tablename = 'sena_dispatch_orders' and indexname like 'sena_dispatch_one_active%';
   ```

5. Deploy the matching `api/sena/index.ts` to a staging preview only after the migration is applied. Until then the new API returns `503 migration_required` for dispatches.

6. Repeat the scenarios in `tests/sena-dispatch-integrity.test.mjs` with separate staging accounts (helper, admin, citizen, pending helper), including two operators dispatching the same unit at the same moment.

The migration runs in one transaction. If any step fails (missing constraint, preflight violation), nothing is applied. There is no down migration; once committed, roll back by restoring the staging snapshot or with a reviewed forward-fix migration.

## Staging validation script

`scripts/validate-staging-sena.mjs` runs 30 checks against a linked staging project:

- accounts and permissions
- dispatch, refusals and reassignment
- five rounds of two helpers in separate sessions claiming one unit at the same moment
- the local `/api/sena` handler against the staging database

It **writes test data** to the target project:

- accounts: `[STG]` display names, `*@abhedya-staging.test` emails
- reports: summaries start with `[STAGING TEST]`
- units: ids start with `UNIT-STGTEST-`

It fetches the API keys through the Supabase CLI and keeps them in memory. Account passwords are rotated on every run and written only to the git-ignored `.env.staging-accounts`.

```powershell
npx.cmd supabase link --project-ref <STAGING_REF>
$env:CONFIRM_STAGING_REF = '<STAGING_REF>'
node scripts/validate-staging-sena.mjs
Remove-Item Env:CONFIRM_STAGING_REF
```

It refuses to run unless `CONFIRM_STAGING_REF` matches the linked project and the project's name contains "staging". It exits 1 if any check fails.

The first run on ABEDYA-T5 Staging (2026-12-18) passed 30 of 30, including the concurrency rounds. It also showed that SANKET report status did not follow SENA for reports that were still `submitted`; migration `20261219000100` fixes this, and the script now checks that dispatch moves the report to `in_progress` and resolve moves it to `resolved`.

## Tests

`npm test` runs `tests/sena-dispatch-integrity.test.mjs` and `tests/sena-api-dispatch.test.mjs` against PGlite, an in-process PostgreSQL that loads every migration. `tests/support/supabaseTestDb.mjs` stubs only `auth.users`, `auth.uid()` and the Supabase roles. RPCs run as `authenticated` with a JWT subject, so grants and RLS apply.

PGlite has a single connection, so two transactions cannot actually wait on each other's row locks. The tests cover the losing side of a race by injecting a competing claim between the checks and the insert, and they assert that both functions take `FOR UPDATE` locks. True parallel contention still needs to be checked against staging.

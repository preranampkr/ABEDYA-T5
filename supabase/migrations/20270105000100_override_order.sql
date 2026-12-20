-- Priority overrides: the latest one wins, chosen by (created_at desc, id desc). created_at
-- defaulted to now(), the transaction's start time, so two overrides in one transaction tied and
-- the random uuid id decided which counted. clock_timestamp() gives each its own time, so the one
-- made last wins. Only the default for new rows changes; no existing row is touched.
alter table public.medha_priority_overrides alter column created_at set default pg_catalog.clock_timestamp();

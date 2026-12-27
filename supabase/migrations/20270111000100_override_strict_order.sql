-- Priority overrides: the latest one wins, chosen by (created_at desc, id desc).
-- 20270105000100 moved the created_at default to clock_timestamp() so two overrides made in one
-- transaction no longer share the transaction's start time. That is not enough on its own: two
-- inserts can still read the same clock value (PostgreSQL's clock is per microsecond; PGlite,
-- which the test suite runs on, is per millisecond), and then the random uuid id decides which
-- override counts, so the one made first can win.
--
-- This trigger makes each new override sort strictly after every override already recorded for
-- the same report: created_at becomes the later of its own value and (latest + 1 microsecond).
-- The order then follows insertion order even when the clock reads the same twice. No existing
-- row is touched, no query changes, and the shift is at most a few microseconds per tie.
-- No application path back-dates an override; one that tried would now be placed last, which is
-- the safe reading of "the most recent decision wins".
begin;

create function public.medha_priority_override_strict_order() returns trigger
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  latest timestamptz;
begin
  -- Security definer so the latest row is seen even where row-level security hides it from the
  -- inserting role. Concurrent transactions on one report are still ordered by commit and the
  -- report's own locks, as before; this guarantees the order within a transaction.
  select o.created_at into latest
  from public.medha_priority_overrides as o
  where o.report_id = new.report_id
  order by o.created_at desc
  limit 1;

  if latest is not null and new.created_at <= latest then
    new.created_at := latest + interval '1 microsecond';
  end if;
  return new;
end;
$$;

alter function public.medha_priority_override_strict_order() owner to postgres;
revoke all on function public.medha_priority_override_strict_order() from public, anon, authenticated;

create trigger medha_priority_override_strict_order
  before insert on public.medha_priority_overrides
  for each row execute function public.medha_priority_override_strict_order();

commit;

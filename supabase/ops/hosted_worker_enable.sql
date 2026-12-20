-- Hosted worker: the database calls POST /api/worker/tick, so the agents run without any machine
-- of ours staying on. Not a migration (pg_cron and pg_net are Supabase extensions that local test
-- databases lack, and enabling the schedule is an operational decision): run it by hand, with approval.
--
-- Before running, store two secrets in Vault (never in this file or in git):
--   select vault.create_secret('<deployment URL>/api/worker/tick', 'abhedya_worker_tick_url');
--   select vault.create_secret('<the same value as ABHEDYA_WORKER_TICK_SECRET in Vercel>', 'abhedya_worker_tick_secret');
-- Undo with supabase/ops/hosted_worker_disable.sql.

create extension if not exists pg_net;
create extension if not exists pg_cron;

create table if not exists public.worker_kicks (
  id boolean primary key default true check (id),
  last_kick_at timestamptz not null default '-infinity'
);
alter table public.worker_kicks enable row level security;
revoke all on public.worker_kicks from public, anon, authenticated;
insert into public.worker_kicks (id) values (true) on conflict do nothing;

-- Asks the hosted worker for one run. With p_debounce, skips if one was asked for in the last
-- 3 seconds (a burst of new tasks needs one run, not one each). Never raises: a missing secret
-- or a network problem must not fail the transaction that queued the task.
create or replace function public.abhedya_worker_kick(p_feeds boolean default false, p_debounce boolean default false)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  url text;
  secret text;
begin
  if p_debounce then
    update public.worker_kicks set last_kick_at = pg_catalog.clock_timestamp()
    where id and last_kick_at < pg_catalog.clock_timestamp() - interval '3 seconds';
    if not found then return; end if;
  end if;
  select decrypted_secret into url from vault.decrypted_secrets where name = 'abhedya_worker_tick_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'abhedya_worker_tick_secret';
  if url is null or secret is null then return; end if;
  perform net.http_post(
    url := url,
    body := pg_catalog.jsonb_build_object('feeds', p_feeds),
    headers := pg_catalog.jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || secret),
    timeout_milliseconds := 55000);
exception when others then
  raise warning 'abhedya_worker_kick: %', sqlerrm;
end;
$$;
revoke all on function public.abhedya_worker_kick(boolean, boolean) from public, anon, authenticated;

-- New work wakes the worker straight away (sent after the inserting transaction commits).
create or replace function public.abhedya_worker_kick_on_task()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.abhedya_worker_kick(false, true);
  return null;
end;
$$;
revoke all on function public.abhedya_worker_kick_on_task() from public, anon, authenticated;
drop trigger if exists abhedya_worker_kick_on_task on public.agent_tasks;
create trigger abhedya_worker_kick_on_task after insert on public.agent_tasks
  for each statement execute function public.abhedya_worker_kick_on_task();

-- The safety net: retries, expired leases and anything the wake-up missed, every minute;
-- environmental feeds every 15 minutes.
select cron.schedule('abhedya-worker-tick', '* * * * *', 'select public.abhedya_worker_kick(false, false)');
select cron.schedule('abhedya-environment-feeds', '*/15 * * * *', 'select public.abhedya_worker_kick(true, false)');

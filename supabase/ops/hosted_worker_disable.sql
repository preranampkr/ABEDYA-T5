-- Stops the hosted worker: removes the schedule and the wake-up trigger. Keeps every task, action
-- and audit row; pending tasks wait in the queue until a worker runs again. The Vault secrets stay
-- (delete them in the dashboard if the hosted worker is retired).
select cron.unschedule(jobname) from cron.job where jobname in ('abhedya-worker-tick', 'abhedya-environment-feeds');
drop trigger if exists abhedya_worker_kick_on_task on public.agent_tasks;

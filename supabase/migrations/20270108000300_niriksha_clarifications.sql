-- NIRIKSHA asks instead of guessing.
--
-- When a new report contradicts an incident on a life-safety fact ("everyone is safe" against
-- people reported trapped, or 0 trapped against some), NIRIKSHA already keeps the two apart and
-- puts the pair to a person. Now the reporters on both sides of the contradiction also get one
-- fixed, in-app question: "Are people still trapped there right now?" (yes / no / not sure).
-- Their answers are shown to the officer next to the comparison.
--
-- Answers are information for a person only. They never link, unlink, send, recall or cancel
-- anything, and they do not change any score. The question is fixed text (no language model).
-- In-app only: nothing here sends SMS or email. Simulated reports and staff-entered reports get
-- no question. One question per report and match review; it can be answered or changed until a
-- person decides the review.
--
-- Forward-only. One new table (row security on, no browser grants), one new trigger, three new
-- functions; the citizen notification kinds gain 'clarification'. No existing row changes.
begin;

alter table public.citizen_notifications drop constraint citizen_notifications_kind_check;
alter table public.citizen_notifications add constraint citizen_notifications_kind_check check (kind in (
  'report_received', 'under_review', 'team_assigned', 'team_on_the_way', 'responder_update',
  'incident_resolved', 'report_closed', 'team_message', 'clarification'));

create table public.niriksha_clarifications (
  id bigint generated always as identity primary key,
  candidate_id bigint not null references public.niriksha_match_candidates(id) on delete cascade,
  report_id text not null references public.sanket_reports(id) on delete cascade,
  user_id uuid not null references public.user_profiles(id) on delete cascade,
  question text not null check (length(pg_catalog.btrim(question)) between 1 and 300),
  answer text check (answer in ('yes', 'no', 'unsure')),
  asked_at timestamptz not null default pg_catalog.now(),
  answered_at timestamptz,
  constraint niriksha_clarification_once unique (candidate_id, report_id),
  constraint niriksha_clarification_answer_shape check ((answer is null) = (answered_at is null))
);
create index niriksha_clarifications_user on public.niriksha_clarifications (user_id, asked_at desc);
alter table public.niriksha_clarifications enable row level security;
revoke all on table public.niriksha_clarifications from public, anon, authenticated;

-- The question. Fixed text, about the place, never about the other reporter.
create function public.niriksha_clarification_question() returns text
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select 'Another report about the same place says something different from yours. Are people still trapped there right now?'::text
$$;

-- On a new match review that contradicts its incident on a life-safety fact: ask every reporter
-- named on either side of the contradiction.
create function public.niriksha_ask_on_contradiction() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  conflicts jsonb;
  rid text;
  rep public.sanket_reports%rowtype;
begin
  if new.decision <> 'pending' or new.band <> 'review' then
    return new;
  end if;
  conflicts := public.niriksha_hard_conflicts(new.report_id, new.incident_id);
  if pg_catalog.jsonb_array_length(conflicts) = 0 then
    return new;
  end if;
  for rid in
    select distinct v ->> 'reportId'
    from pg_catalog.jsonb_array_elements(conflicts) c, pg_catalog.jsonb_array_elements(c -> 'values') v
    where v ->> 'reportId' is not null
  loop
    select * into rep from public.sanket_reports where id = rid;
    continue when rep.id is null or rep.owner_id is null or rep.simulation_run_id is not null
      or rep.origin_kind <> 'user_submission';
    insert into public.niriksha_clarifications (candidate_id, report_id, user_id, question)
    values (new.id, rep.id, rep.owner_id, public.niriksha_clarification_question())
    on conflict on constraint niriksha_clarification_once do nothing;
    if found then
      perform public.citizen_notify(rep.id, 'clarification', 'A quick question about your report',
        public.niriksha_clarification_question() || ' Please answer in "Questions for you".',
        'clarify:' || new.id || ':' || rep.id);
    end if;
  end loop;
  return new;
end;
$$;

create trigger niriksha_ask_on_contradiction after insert on public.niriksha_match_candidates
  for each row execute function public.niriksha_ask_on_contradiction();

-- The citizen's own questions, newest first. Open while the match review is undecided.
create function public.companion_my_clarifications() returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not public.has_active_role('victim') then
    raise exception 'An active citizen account is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', q.id, 'reportId', q.report_id, 'question', q.question, 'answer', q.answer,
      'askedAt', q.asked_at, 'answeredAt', q.answered_at, 'open', c.decision = 'pending')
      order by q.asked_at desc, q.id desc)
    from public.niriksha_clarifications q
    join public.niriksha_match_candidates c on c.id = q.candidate_id
    where q.user_id = auth.uid()), '[]'::jsonb);
end;
$$;

-- The citizen answers (or changes) their own answer while the review is undecided.
create function public.companion_answer_clarification(p_id bigint, p_answer text) returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  q public.niriksha_clarifications%rowtype;
  decision text;
begin
  if auth.uid() is null or not public.has_active_role('victim') then
    raise exception 'An active citizen account is required' using errcode = '42501';
  end if;
  if p_answer is null or p_answer not in ('yes', 'no', 'unsure') then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_answer', 'message', 'Answer yes, no or not sure.');
  end if;
  select * into q from public.niriksha_clarifications where id = p_id and user_id = auth.uid() for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'This question was not found.');
  end if;
  select c.decision into decision from public.niriksha_match_candidates c where c.id = q.candidate_id;
  if decision <> 'pending' then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'closed', 'message', 'A person has already decided. Thank you.');
  end if;
  update public.niriksha_clarifications set answer = p_answer, answered_at = pg_catalog.now() where id = q.id;
  insert into public.audit_records (actor_id, actor_kind, actor_label, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), 'human', 'Reporter', 'niriksha_clarification_answered', 'niriksha_match_candidate', q.candidate_id::text,
    pg_catalog.jsonb_build_object('report_id', q.report_id, 'answer', p_answer, 'previous', q.answer));
  return pg_catalog.jsonb_build_object('ok', true, 'id', q.id, 'answer', p_answer);
end;
$$;

-- What the reporters answered, for the officer deciding the review. No names or contact details.
create function public.niriksha_candidate_clarifications(p_candidate_id bigint) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', q.report_id, 'question', q.question, 'answer', q.answer, 'askedAt', q.asked_at, 'answeredAt', q.answered_at)
      order by q.report_id)
    from public.niriksha_clarifications q where q.candidate_id = p_candidate_id), '[]'::jsonb);
end;
$$;

alter function public.niriksha_clarification_question() owner to postgres;
alter function public.niriksha_ask_on_contradiction() owner to postgres;
alter function public.companion_my_clarifications() owner to postgres;
alter function public.companion_answer_clarification(bigint, text) owner to postgres;
alter function public.niriksha_candidate_clarifications(bigint) owner to postgres;
revoke all on function public.niriksha_clarification_question() from public, anon, authenticated;
revoke all on function public.niriksha_ask_on_contradiction() from public, anon, authenticated;
revoke all on function public.companion_my_clarifications() from public, anon;
revoke all on function public.companion_answer_clarification(bigint, text) from public, anon;
revoke all on function public.niriksha_candidate_clarifications(bigint) from public, anon;
grant execute on function public.companion_my_clarifications() to authenticated;
grant execute on function public.companion_answer_clarification(bigint, text) to authenticated;
grant execute on function public.niriksha_candidate_clarifications(bigint) to authenticated;

commit;

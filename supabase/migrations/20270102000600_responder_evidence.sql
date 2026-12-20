-- What a responder should know before acting: a read-only evidence summary for one incident.
--
-- companion_incident_evidence(report, dataset mode) returns, for the assigned responder (or an
-- admin) only:
--   report        what was reported (category, urgency, people trapped/injured/vulnerable, needs,
--                 place) and whether it is verified, and whether the reporter's identity is
--                 unverified (anonymous public report)
--   assessment    TATPAR's recorded assessment: priority, score, confidence, rules version, and
--                 whether TATPAR asks a person to check it, with the reasons
--   picture       NIRIKSHA's latest comparison: summary, contradictions and disagreements,
--                 contradicting reports waiting for a match review, facts confirmed by several reporters,
--                 single-source unverified claims, and what is still unknown
--   checks        one list of everything that is disputed or unconfirmed
-- No reporter names, phone numbers or account details are included. Read-only.
--
-- Forward-only. No record changes.
begin;

create function public.companion_incident_evidence(p_report_id text, p_dataset_mode text default 'live_demo')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  actor uuid := auth.uid();
  report_row public.sanket_reports%rowtype;
  inc_id text;
  pic jsonb;
  stored public.medha_incident_analysis%rowtype;
  anonymous boolean;
  checks jsonb := '[]'::jsonb;
begin
  if actor is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active responder access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  select * into report_row from public.sanket_reports where id = p_report_id and origin_kind = 'user_submission';
  if report_row.id is null then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'incident_not_found', 'message', 'Incident not found.');
  end if;
  if not public.has_active_role('admin') and not public.ops_helper_assigned(actor, p_report_id) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'not_assigned', 'message', 'Only the responder assigned to this incident can see its evidence.');
  end if;
  if not public.ops_dataset_visible(p_dataset_mode,
       public.ops_dataset_of(report_row.simulation_run_id, report_row.id, report_row.summary), report_row.simulation_run_id, null) then
    return pg_catalog.jsonb_build_object('ok', false, 'code', 'dataset_mismatch', 'message', 'This incident belongs to a different dataset than this screen.');
  end if;

  select m.incident_id into inc_id from public.niriksha_incident_reports m where m.report_id = report_row.id and m.ended_at is null;
  if inc_id is not null then
    select p.picture into pic from public.niriksha_incident_pictures p where p.incident_id = inc_id order by p.id desc limit 1;
  end if;
  select * into stored from public.medha_incident_analysis where report_id = report_row.id;
  select coalesce(u.is_anonymous, false) into anonymous from auth.users u where u.id = report_row.owner_id;

  if report_row.verification_status <> 'verified' then
    checks := checks || pg_catalog.to_jsonb(('The report is ' || report_row.verification_status::text || ': confirm on arrival')::text);
  end if;
  if coalesce(anonymous, false) then
    checks := checks || pg_catalog.to_jsonb('The reporter''s identity is not verified (public report)'::text);
  end if;
  if pic is not null then
    checks := checks || coalesce((select pg_catalog.jsonb_agg(c ->> 'statement') from pg_catalog.jsonb_array_elements(pic -> 'conflicts') c), '[]'::jsonb);
    checks := checks || coalesce(pic -> 'reviewReasons', '[]'::jsonb);
    -- Reports waiting for a match review that contradict this incident on a life-safety fact.
    checks := checks || coalesce((select pg_catalog.jsonb_agg('Waiting for review: ' || (x ->> 'statement'))
                                  from public.niriksha_match_candidates mc,
                                       pg_catalog.jsonb_array_elements(public.niriksha_hard_conflicts(mc.report_id, mc.incident_id)) x
                                  where mc.incident_id = inc_id and mc.decision = 'pending'), '[]'::jsonb);
    checks := checks || coalesce((select pg_catalog.jsonb_agg(u ->> 'statement') from pg_catalog.jsonb_array_elements(pic -> 'unverifiedClaims') u), '[]'::jsonb);
  end if;
  if coalesce((stored.factors ->> 'reviewRequired')::boolean, false) then
    checks := checks || coalesce(stored.factors -> 'reviewReasons', '[]'::jsonb);
  end if;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'reportId', report_row.id,
    'incidentId', inc_id,
    'report', pg_catalog.jsonb_build_object(
      'category', report_row.category, 'urgency', report_row.urgency, 'summary', report_row.summary,
      'locality', report_row.locality, 'district', report_row.district,
      'peopleTrapped', report_row.people_trapped_count, 'injured', report_row.reported_injuries_count,
      'vulnerable', report_row.vulnerable_people_count, 'needs', pg_catalog.to_jsonb(report_row.assistance_needs),
      'verification', report_row.verification_status, 'identityUnverified', coalesce(anonymous, false)),
    'assessment', case when stored.report_id is null then null else pg_catalog.jsonb_build_object(
      'priority', stored.suggested_priority, 'score', stored.score, 'confidence', stored.confidence,
      'rules', stored.algorithm_version, 'assessedAt', stored.assessed_at,
      'reviewRequired', coalesce((stored.factors ->> 'reviewRequired')::boolean, false),
      'reviewReasons', coalesce(stored.factors -> 'reviewReasons', '[]'::jsonb),
      'factors', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('label', f ->> 'label', 'points', (f ->> 'points')::integer))
                           from pg_catalog.jsonb_array_elements(stored.factors -> 'factors') f), '[]'::jsonb)) end,
    'picture', case when pic is null then null else pg_catalog.jsonb_build_object(
      'summary', pic ->> 'summary', 'reportCount', pic -> 'reportCount', 'reporterCount', pic -> 'reporterCount',
      'confirmed', coalesce((select pg_catalog.jsonb_agg(c ->> 'statement') from pg_catalog.jsonb_array_elements(pic -> 'corroborated') c), '[]'::jsonb),
      'conflicts', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('severity', c ->> 'severity', 'statement', c ->> 'statement'))
                             from pg_catalog.jsonb_array_elements(pic -> 'conflicts') c), '[]'::jsonb),
      'unconfirmed', coalesce((select pg_catalog.jsonb_agg(u ->> 'statement') from pg_catalog.jsonb_array_elements(pic -> 'unverifiedClaims') u), '[]'::jsonb),
      'unknown', coalesce(pic -> 'missing', '[]'::jsonb),
      'computedAt', null) end,
    'checks', (select coalesce(pg_catalog.jsonb_agg(distinct x), '[]'::jsonb) from pg_catalog.jsonb_array_elements_text(checks) x));
end;
$$;

alter function public.companion_incident_evidence(text, text) owner to postgres;
revoke all on function public.companion_incident_evidence(text, text) from public, anon;
grant execute on function public.companion_incident_evidence(text, text) to authenticated;

commit;

-- NIRIKSHA incident picture: name contradicting reports that wait for review.
--
-- A report held for human review (niriksha_match_candidates, pending) is not part of the
-- incident, so its contradictions were missing from the picture and the summary could say
-- "No conflicting details found" while a contradicting report waited. The picture now lists
-- every pending review with its conflicts (pendingReviews), says in the summary which
-- related reports contradict the incident, lowers confidence while they wait, and asks a
-- person to check. Everything else is unchanged. Pictures are re-recorded when a review is
-- created or decided (existing trigger).
--
-- Forward-only. No record changes.
begin;

create or replace function public.niriksha_build_incident_picture(p_incident text) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  members jsonb;
  ids text[];
  n integer;
  reporters integer;
  conflicts jsonb := '[]'::jsonb;
  common jsonb := '[]'::jsonb;
  corroborated jsonb := '[]'::jsonb;
  unverified jsonb := '[]'::jsonb;
  missing jsonb := '[]'::jsonb;
  factors jsonb := '[]'::jsonb;
  review jsonb := '[]'::jsonb;
  cmp jsonb;
  c jsonb;
  i integer;
  j integer;
  hard integer;
  soft integer;
  confidence numeric := 0.5;
  rec record;
  summary text;
  trapped_max integer;
  trapped_min integer;
  primary_verified boolean;
  all_anonymous boolean;
  pending_reviews integer;
  pending jsonb := '[]'::jsonb;
  pending_contradicting integer := 0;
  pending_statements text;
  cand record;
  cand_conflicts jsonb;
begin
  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'reportId', r.id, 'role', m.role, 'cause', m.cause, 'linkedBy', m.linked_by_label, 'score', m.score,
      'whyLinked', coalesce(m.reasons, '[]'::jsonb), 'linkedAt', m.linked_at, 'createdAt', r.created_at,
      'category', r.category, 'urgency', r.urgency, 'locality', r.locality,
      'peopleTrapped', r.people_trapped_count, 'injured', r.reported_injuries_count,
      'vulnerable', r.vulnerable_people_count, 'affected', r.people_affected_count,
      'needs', pg_catalog.to_jsonb(r.assistance_needs), 'verification', r.verification_status,
      'identityUnverified', coalesce(u.is_anonymous, false)) order by m.role desc, r.created_at, r.id),
    pg_catalog.array_agg(r.id order by m.role desc, r.created_at, r.id)
  into members, ids
  from public.niriksha_incident_reports m
  join public.sanket_reports r on r.id = m.report_id
  left join auth.users u on u.id = r.owner_id
  where m.incident_id = p_incident and m.ended_at is null;
  if members is null then
    return null;
  end if;
  n := cardinality(ids);
  select count(distinct coalesce(r.owner_id::text, r.id)) into reporters from public.sanket_reports r where r.id = any(ids);

  -- Pairwise conflicts (each stated once).
  for i in 1 .. n loop
    for j in i + 1 .. n loop
      cmp := public.niriksha_compare_reports(ids[i], ids[j]);
      for c in select x from pg_catalog.jsonb_array_elements(cmp -> 'conflicts') x loop
        if not conflicts @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('statement', c ->> 'statement')) then
          conflicts := conflicts || c;
        end if;
      end loop;
    end loop;
  end loop;
  select count(*) filter (where x ->> 'severity' = 'hard'), count(*) filter (where x ->> 'severity' = 'soft')
  into hard, soft from pg_catalog.jsonb_array_elements(conflicts) x;

  -- Reports held for a person to review against this incident: what they contradict.
  for cand in
    select c.id, c.report_id, c.matched_report_id, c.score, c.band, c.created_at
    from public.niriksha_match_candidates c
    where c.incident_id = p_incident and c.decision = 'pending'
    order by c.created_at, c.id
  loop
    cand_conflicts := '[]'::jsonb;
    for c in select x from pg_catalog.jsonb_array_elements(
               (public.niriksha_compare_reports(cand.report_id, cand.matched_report_id) -> 'conflicts')
               || public.niriksha_hard_conflicts(cand.report_id, p_incident)) x loop
      if not cand_conflicts @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('statement', c ->> 'statement')) then
        cand_conflicts := cand_conflicts || c;
      end if;
    end loop;
    if exists (select 1 from pg_catalog.jsonb_array_elements(cand_conflicts) x where x ->> 'severity' = 'hard') then
      pending_contradicting := pending_contradicting + 1;
    end if;
    pending := pending || pg_catalog.jsonb_build_object('candidateId', cand.id, 'reportId', cand.report_id,
      'matchedReportId', cand.matched_report_id, 'score', cand.score, 'band', cand.band, 'since', cand.created_at,
      'contradicts', exists (select 1 from pg_catalog.jsonb_array_elements(cand_conflicts) x where x ->> 'severity' = 'hard'),
      'conflicts', cand_conflicts);
  end loop;
  select pg_catalog.string_agg(distinct x ->> 'statement', '; ') into pending_statements
  from pg_catalog.jsonb_array_elements(pending) p, pg_catalog.jsonb_array_elements(p -> 'conflicts') x
  where (p ->> 'contradicts')::boolean and x ->> 'severity' = 'hard';

  -- Facts per kind, with who reported them.
  for rec in
    select 'people trapped' as label, count(distinct coalesce(r.owner_id::text, r.id)) as owners,
           pg_catalog.array_agg(r.id order by r.id) as reports, bool_and(r.verification_status <> 'verified') as all_unverified
    from public.sanket_reports r where r.id = any(ids) and r.people_trapped_count > 0
    union all
    select 'injured people', count(distinct coalesce(r.owner_id::text, r.id)), pg_catalog.array_agg(r.id order by r.id), bool_and(r.verification_status <> 'verified')
    from public.sanket_reports r where r.id = any(ids) and r.reported_injuries_count > 0
    union all
    select 'vulnerable people', count(distinct coalesce(r.owner_id::text, r.id)), pg_catalog.array_agg(r.id order by r.id), bool_and(r.verification_status <> 'verified')
    from public.sanket_reports r where r.id = any(ids) and r.vulnerable_people_count > 0
    union all
    select 'need: ' || need::text, count(distinct coalesce(r.owner_id::text, r.id)), pg_catalog.array_agg(r.id order by r.id), bool_and(r.verification_status <> 'verified')
    from public.sanket_reports r, pg_catalog.unnest(r.assistance_needs) need where r.id = any(ids) group by need
  loop
    continue when rec.label is null or rec.owners = 0;
    if rec.owners >= 2 then
      corroborated := corroborated || pg_catalog.jsonb_build_object('fact', rec.label, 'reporters', rec.owners,
        'reports', pg_catalog.to_jsonb(rec.reports),
        'statement', initcap(replace(rec.label, 'need: ', '')) || (case when rec.label like 'need: %' then ' needed' else ' reported' end)
          || ' by ' || rec.owners || ' independent reporters');
    elsif rec.all_unverified then
      unverified := unverified || pg_catalog.jsonb_build_object('claim', rec.label, 'reports', pg_catalog.to_jsonb(rec.reports),
        'statement', 'Only ' || pg_catalog.array_to_string(rec.reports, ', ') || ' reports ' || replace(rec.label, 'need: ', 'a need for ')
          || ', and that report is not verified');
    end if;
    if n > 1 and cardinality(rec.reports) = n then
      common := common || pg_catalog.to_jsonb('Every report mentions ' || replace(rec.label, 'need: ', 'a need for '));
    end if;
  end loop;

  if n > 1 and (select count(distinct r.category) from public.sanket_reports r where r.id = any(ids)) = 1 then
    common := common || pg_catalog.to_jsonb('Every report is about ' || replace((select r.category::text from public.sanket_reports r where r.id = ids[1]), '_', ' '));
  end if;
  if n > 1 and (select count(distinct lower(btrim(r.locality))) from public.sanket_reports r where r.id = any(ids)) = 1 then
    common := common || pg_catalog.to_jsonb('Every report gives the locality ' || (select r.locality from public.sanket_reports r where r.id = ids[1]));
  end if;

  if not exists (select 1 from public.sanket_reports r where r.id = any(ids) and r.people_trapped_count is not null) then
    missing := missing || pg_catalog.to_jsonb('No report says whether anyone is trapped'::text);
  end if;
  if not exists (select 1 from public.sanket_reports r where r.id = any(ids) and r.reported_injuries_count is not null) then
    missing := missing || pg_catalog.to_jsonb('No report says whether anyone is injured'::text);
  end if;
  if not exists (select 1 from public.sanket_reports r where r.id = any(ids) and r.vulnerable_people_count is not null) then
    missing := missing || pg_catalog.to_jsonb('No report says whether vulnerable people are present'::text);
  end if;
  if not exists (select 1 from public.sanket_reports r where r.id = any(ids) and r.latitude is not null) then
    missing := missing || pg_catalog.to_jsonb('No report has map coordinates'::text);
  end if;

  -- Summary from the facts above only.
  select max(r.people_trapped_count), min(r.people_trapped_count) into trapped_max, trapped_min
  from public.sanket_reports r where r.id = any(ids) and r.people_trapped_count is not null;
  summary := n || case when n = 1 then ' report' else ' reports' end || ' from ' || reporters
    || case when reporters = 1 then ' reporter' else ' reporters' end || ' about '
    || (select pg_catalog.string_agg(distinct replace(r.category::text, '_', ' '), ' / ') from public.sanket_reports r where r.id = any(ids))
    || ' in ' || (select pg_catalog.string_agg(distinct r.locality, ', ') from public.sanket_reports r where r.id = any(ids)) || '. '
    || case
         when trapped_max is null then 'Nobody has said whether people are trapped. '
         when exists (select 1 from pg_catalog.jsonb_array_elements(conflicts) x where x ->> 'field' = 'people trapped') then
           'Reports disagree on people trapped (' || trapped_min || ' to ' || trapped_max || '); this must be checked. '
         when trapped_max = 0 then 'No one is reported trapped. '
         else trapped_max || ' people reported trapped. '
       end
    || coalesce('Needs reported: ' || (select pg_catalog.string_agg(distinct need::text, ', ')
         from public.sanket_reports r, pg_catalog.unnest(r.assistance_needs) need where r.id = any(ids)) || '. ', '')
    || case when hard + soft > 0 then (hard + soft) || ' conflicting detail' || case when hard + soft = 1 then '' else 's' end || ' listed below.'
            when pending_contradicting > 0 then 'The reports in this incident agree with each other.'
            else 'No conflicting details found.' end
    || case when pending_contradicting > 0 then ' ' || pending_contradicting || ' related report' || case when pending_contradicting = 1 then ' is' else 's are' end
            || ' waiting for review and contradict' || case when pending_contradicting = 1 then 's' else '' end || ' this incident: ' || pending_statements || '.'
            else '' end;

  -- Confidence and its factors.
  factors := factors || pg_catalog.jsonb_build_object('factor', 'base', 'delta', 0.5, 'explanation', 'Starting point for any incident');
  if reporters > 1 then
    confidence := confidence + least(0.3, (reporters - 1) * 0.1);
    factors := factors || pg_catalog.jsonb_build_object('factor', 'independent reporters', 'delta', least(0.3, (reporters - 1) * 0.1),
      'explanation', reporters || ' different reporters');
  end if;
  select r.verification_status = 'verified' into primary_verified
  from public.niriksha_incidents i join public.niriksha_incident_reports m on m.id = i.primary_membership_id
  join public.sanket_reports r on r.id = m.report_id where i.id = p_incident;
  if primary_verified then
    confidence := confidence + 0.15;
    factors := factors || pg_catalog.jsonb_build_object('factor', 'primary verified', 'delta', 0.15, 'explanation', 'The primary report was verified by a person');
  end if;
  if hard > 0 then
    confidence := confidence - 0.15 * hard;
    factors := factors || pg_catalog.jsonb_build_object('factor', 'life-safety contradictions', 'delta', -0.15 * hard, 'explanation', hard || ' found');
  end if;
  if soft > 0 then
    confidence := confidence - 0.05 * soft;
    factors := factors || pg_catalog.jsonb_build_object('factor', 'other disagreements', 'delta', -0.05 * soft, 'explanation', soft || ' found');
  end if;
  select bool_and(coalesce(u.is_anonymous, false)) into all_anonymous
  from public.sanket_reports r left join auth.users u on u.id = r.owner_id where r.id = any(ids);
  if pending_contradicting > 0 then
    confidence := confidence - 0.1;
    factors := factors || pg_catalog.jsonb_build_object('factor', 'contradicting report awaiting review', 'delta', -0.1,
      'explanation', pending_contradicting || ' related report' || case when pending_contradicting = 1 then '' else 's' end || ' held for review contradict this incident');
  end if;
  if all_anonymous then
    confidence := confidence - 0.05;
    factors := factors || pg_catalog.jsonb_build_object('factor', 'identities unverified', 'delta', -0.05, 'explanation', 'Every report came from an anonymous session');
  end if;
  confidence := round(greatest(0.05, least(0.95, confidence)), 2);

  if hard > 0 then review := review || pg_catalog.to_jsonb('Reports contradict each other on a life-safety fact'::text); end if;
  if soft > 0 then review := review || pg_catalog.to_jsonb('Reports disagree on some details'::text); end if;
  if not coalesce(primary_verified, false) then review := review || pg_catalog.to_jsonb('The primary report is not verified'::text); end if;
  if jsonb_array_length(unverified) > 0 then review := review || pg_catalog.to_jsonb('Some claims come from a single unverified report'::text); end if;
  select count(*) into pending_reviews from public.niriksha_match_candidates where incident_id = p_incident and decision = 'pending';
  if pending_contradicting > 0 then
    review := review || pg_catalog.to_jsonb('A related report waiting for review contradicts this incident'::text);
  end if;
  if pending_reviews > 0 then
    review := review || pg_catalog.to_jsonb(pending_reviews || ' possible related report' || case when pending_reviews = 1 then ' is' else 's are' end || ' waiting for a match review');
  end if;

  return pg_catalog.jsonb_build_object(
    'incidentId', p_incident, 'reports', members, 'reportCount', n, 'reporterCount', reporters,
    'commonFindings', common, 'corroborated', corroborated, 'conflicts', conflicts,
    'unverifiedClaims', unverified, 'missing', missing, 'summary', summary,
    'pendingReviews', pending,
    'confidence', pg_catalog.jsonb_build_object('value', confidence, 'factors', factors),
    'reviewRequired', jsonb_array_length(review) > 0, 'reviewReasons', review,
    'method', 'niriksha-conflicts-v2');
end;
$$;


alter function public.niriksha_build_incident_picture(text) owner to postgres;
revoke all on function public.niriksha_build_incident_picture(text) from public, anon, authenticated;
grant execute on function public.niriksha_build_incident_picture(text) to service_role;

commit;

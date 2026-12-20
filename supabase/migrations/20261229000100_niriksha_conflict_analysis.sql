-- NIRIKSHA conflict analysis: how related reports agree, disagree, corroborate each other
-- or stand alone, recorded as an auditable incident picture.
--
-- 1. niriksha_compare_reports(a, b): a field-by-field comparison of two reports (people
--    trapped, injured, vulnerable and affected; urgency; needs; location; and statements such
--    as "everyone is safe" against reports of people trapped). Every difference is a conflict
--    with the values each report gave; "hard" means a life-safety contradiction.
-- 2. niriksha_build_incident_picture(incident): the structured picture of an incident's active
--    reports: related reports and why each was linked; common, corroborated, conflicting,
--    unverified (single-source) and missing information; a summary built only from those
--    facts (disagreements are stated as such, never averaged away); confidence with its
--    factors; and whether a person must review it, with the reasons.
-- 3. niriksha_incident_pictures: an append-only history of pictures, written whenever an
--    incident's reports change (link, merge, unlink, primary change) or one is verified or
--    disputed, only when the picture changed. Helpers and admins can read it.
-- 4. Matching: a report that would be linked automatically, but contradicts that incident's
--    reports on a life-safety fact, is kept for a person to review instead; the conflicts are
--    recorded with the match review. Nearby reports are never assumed to be one incident
--    just because they are near.
-- 5. niriksha_candidate_comparison(candidate): the comparison behind a match review, for staff.
--
-- Original reports are never changed. Contact details are never included.
-- Forward-only. Existing incidents get their first picture at their next change.
begin;

-- ---------------------------------------------------------------------------
-- Comparison
-- ---------------------------------------------------------------------------

create function public.niriksha_count_difference(
  p_label text, p_a text, p_a_value integer, p_b text, p_b_value integer, p_zero_is_hard boolean
) returns jsonb
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case
    when p_a_value is null or p_b_value is null then null
    when p_a_value = p_b_value then pg_catalog.jsonb_build_object('agree', true,
      'statement', p_a || ' and ' || p_b || ' both report ' || p_a_value || ' ' || p_label)
    when least(p_a_value, p_b_value) = 0 then pg_catalog.jsonb_build_object('agree', false,
      'severity', case when p_zero_is_hard then 'hard' else 'soft' end, 'field', p_label,
      'statement', (case when p_a_value = 0 then p_a else p_b end) || ' reports no ' || p_label || '; '
        || (case when p_a_value = 0 then p_b else p_a end) || ' reports ' || greatest(p_a_value, p_b_value),
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', p_a, 'value', p_a_value),
                                             pg_catalog.jsonb_build_object('reportId', p_b, 'value', p_b_value)))
    when greatest(p_a_value, p_b_value) >= 2 * least(p_a_value, p_b_value)
         and greatest(p_a_value, p_b_value) - least(p_a_value, p_b_value) >= 3 then pg_catalog.jsonb_build_object('agree', false,
      'severity', 'soft', 'field', p_label,
      'statement', 'Reports disagree on ' || p_label || ': ' || p_a || ' says ' || p_a_value || ', ' || p_b || ' says ' || p_b_value,
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', p_a, 'value', p_a_value),
                                             pg_catalog.jsonb_build_object('reportId', p_b, 'value', p_b_value)))
    else pg_catalog.jsonb_build_object('agree', true,
      'statement', p_a || ' and ' || p_b || ' give similar counts of ' || p_label || ' (' || p_a_value || ', ' || p_b_value || ')')
  end
$$;

-- The phrase in a report that says nobody is in danger, if any.
create function public.niriksha_all_safe_phrase(p_text text) returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select (pg_catalog.regexp_match(lower(coalesce(p_text, '')),
    '(no ?one is trapped|nobody is trapped|no one trapped|nobody trapped|none trapped|everyone is safe|everyone safe|all are safe|all safe|everyone (has been|was) evacuated|already evacuated|all evacuated|no one inside|nobody inside)'))[1]
$$;

create function public.niriksha_compare_reports(p_a text, p_b text) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  a public.sanket_reports%rowtype;
  b public.sanket_reports%rowtype;
  result jsonb;
  agreements jsonb := '[]'::jsonb;
  conflicts jsonb := '[]'::jsonb;
  item jsonb;
  phrase text;
  dist numeric;
  shared text[];
begin
  select * into a from public.sanket_reports where id = p_a;
  select * into b from public.sanket_reports where id = p_b;
  if a.id is null or b.id is null then
    return pg_catalog.jsonb_build_object('agreements', '[]'::jsonb, 'conflicts', '[]'::jsonb, 'hard', 0, 'soft', 0);
  end if;

  for item in select x from (values
      (public.niriksha_count_difference('people trapped', a.id, a.people_trapped_count, b.id, b.people_trapped_count, true)),
      (public.niriksha_count_difference('injured people', a.id, a.reported_injuries_count, b.id, b.reported_injuries_count, false)),
      (public.niriksha_count_difference('vulnerable people', a.id, a.vulnerable_people_count, b.id, b.vulnerable_people_count, false)),
      (public.niriksha_count_difference('people affected', a.id, a.people_affected_count, b.id, b.people_affected_count, false))) v(x)
    where x is not null loop
    if (item ->> 'agree')::boolean then agreements := agreements || pg_catalog.to_jsonb(item ->> 'statement');
    else conflicts := conflicts || (item - 'agree'); end if;
  end loop;

  -- "Everyone is safe" against people reported trapped.
  phrase := public.niriksha_all_safe_phrase(a.summary || ' ' || coalesce(a.details, ''));
  if phrase is not null and coalesce(b.people_trapped_count, 0) > 0 then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'people trapped', 'severity', 'hard',
      'statement', a.id || ' says "' || phrase || '"; ' || b.id || ' reports ' || b.people_trapped_count || ' people trapped',
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', a.id, 'value', phrase),
                                             pg_catalog.jsonb_build_object('reportId', b.id, 'value', b.people_trapped_count)));
  end if;
  phrase := public.niriksha_all_safe_phrase(b.summary || ' ' || coalesce(b.details, ''));
  if phrase is not null and coalesce(a.people_trapped_count, 0) > 0 then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'people trapped', 'severity', 'hard',
      'statement', b.id || ' says "' || phrase || '"; ' || a.id || ' reports ' || a.people_trapped_count || ' people trapped',
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', b.id, 'value', phrase),
                                             pg_catalog.jsonb_build_object('reportId', a.id, 'value', a.people_trapped_count)));
  end if;

  if (a.urgency = 'critical' and b.urgency = 'low') or (a.urgency = 'low' and b.urgency = 'critical') then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'urgency', 'severity', 'soft',
      'statement', 'Urgency differs: ' || a.id || ' says ' || a.urgency || ', ' || b.id || ' says ' || b.urgency,
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', a.id, 'value', a.urgency),
                                             pg_catalog.jsonb_build_object('reportId', b.id, 'value', b.urgency)));
  elsif a.urgency = b.urgency then
    agreements := agreements || pg_catalog.to_jsonb('Both report ' || a.urgency || ' urgency');
  end if;

  if a.latitude is not null and b.latitude is not null then
    dist := round(public.agent_haversine_km(a.latitude, a.longitude, b.latitude, b.longitude)::numeric, 2);
    if dist > 1 then
      conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'location', 'severity', 'soft',
        'statement', 'Reported locations are ' || dist || ' km apart', 'values', pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object('reportId', a.id, 'value', a.locality), pg_catalog.jsonb_build_object('reportId', b.id, 'value', b.locality)));
    else
      agreements := agreements || pg_catalog.to_jsonb('Locations ' || dist || ' km apart');
    end if;
  end if;

  select coalesce(pg_catalog.array_agg(n::text order by n::text), '{}') into shared
  from pg_catalog.unnest(a.assistance_needs) n where n = any(b.assistance_needs);
  if cardinality(shared) > 0 then
    agreements := agreements || pg_catalog.to_jsonb('Both need ' || pg_catalog.array_to_string(shared, ', '));
  end if;

  return pg_catalog.jsonb_build_object('agreements', agreements, 'conflicts', conflicts,
    'hard', (select count(*) from pg_catalog.jsonb_array_elements(conflicts) c where c ->> 'severity' = 'hard'),
    'soft', (select count(*) from pg_catalog.jsonb_array_elements(conflicts) c where c ->> 'severity' = 'soft'));
end;
$$;

-- Life-safety contradictions between a report and the active reports of an incident.
create function public.niriksha_hard_conflicts(p_report text, p_incident text) returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(c), '[]'::jsonb)
  from public.niriksha_incident_reports m,
       lateral pg_catalog.jsonb_array_elements(public.niriksha_compare_reports(p_report, m.report_id) -> 'conflicts') c
  where m.incident_id = p_incident and m.ended_at is null and m.report_id <> p_report and c ->> 'severity' = 'hard'
$$;

-- ---------------------------------------------------------------------------
-- Incident picture
-- ---------------------------------------------------------------------------

create function public.niriksha_build_incident_picture(p_incident text) returns jsonb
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
    || case when hard + soft > 0 then (hard + soft) || ' conflicting detail' || case when hard + soft = 1 then '' else 's' end || ' listed below.' else 'No conflicting details found.' end;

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
  if pending_reviews > 0 then
    review := review || pg_catalog.to_jsonb(pending_reviews || ' possible related report' || case when pending_reviews = 1 then ' is' else 's are' end || ' waiting for a match review');
  end if;

  return pg_catalog.jsonb_build_object(
    'incidentId', p_incident, 'reports', members, 'reportCount', n, 'reporterCount', reporters,
    'commonFindings', common, 'corroborated', corroborated, 'conflicts', conflicts,
    'unverifiedClaims', unverified, 'missing', missing, 'summary', summary,
    'confidence', pg_catalog.jsonb_build_object('value', confidence, 'factors', factors),
    'reviewRequired', jsonb_array_length(review) > 0, 'reviewReasons', review,
    'method', 'niriksha-conflicts-v1');
end;
$$;

create table public.niriksha_incident_pictures (
  id bigint generated always as identity primary key,
  incident_id text not null references public.niriksha_incidents(id) on delete restrict,
  digest text not null,
  picture jsonb not null,
  cause text not null,
  computed_at timestamptz not null default pg_catalog.now()
);
create index niriksha_incident_pictures_latest on public.niriksha_incident_pictures (incident_id, id desc);
alter table public.niriksha_incident_pictures enable row level security;
create policy niriksha_incident_pictures_staff_read on public.niriksha_incident_pictures
  for select to authenticated using (public.has_active_role('helper') or public.has_active_role('admin'));
revoke all on public.niriksha_incident_pictures from public, anon, authenticated;
grant select on public.niriksha_incident_pictures to authenticated;
create trigger niriksha_incident_pictures_append_only before update or delete on public.niriksha_incident_pictures
  for each row execute function public.niriksha_history_append_only();

-- Records a new picture when it differs from the latest one.
create function public.niriksha_record_picture(p_incident text, p_cause text) returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  pic jsonb;
  d text;
begin
  if p_incident is null then return; end if;
  pic := public.niriksha_build_incident_picture(p_incident);
  if pic is null then return; end if;
  d := pg_catalog.md5(pic::text);
  if d is distinct from (select digest from public.niriksha_incident_pictures where incident_id = p_incident order by id desc limit 1) then
    insert into public.niriksha_incident_pictures (incident_id, digest, picture, cause) values (p_incident, d, pic, p_cause);
  end if;
end;
$$;

create function public.niriksha_picture_on_membership() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.niriksha_record_picture(new.incident_id,
    case when tg_op = 'INSERT' then 'report_' || new.cause else 'report_' || coalesce(new.end_reason, 'changed') end);
  return null;
end;
$$;
create trigger niriksha_picture_on_membership after insert or update on public.niriksha_incident_reports
  for each row execute function public.niriksha_picture_on_membership();

create function public.niriksha_picture_on_verification() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.verification_status is distinct from old.verification_status then
    perform public.niriksha_record_picture(public.niriksha_active_incident_of(new.id), 'verification_' || new.verification_status);
  end if;
  return null;
end;
$$;
create trigger niriksha_picture_on_verification after update of verification_status on public.sanket_reports
  for each row execute function public.niriksha_picture_on_verification();

-- A pending match review changes what the picture asks a person to do.
create function public.niriksha_picture_on_candidate() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.niriksha_record_picture(new.incident_id, 'match_review_' || new.decision);
  return null;
end;
$$;
create trigger niriksha_picture_on_candidate after insert or update of decision on public.niriksha_match_candidates
  for each row execute function public.niriksha_picture_on_candidate();

-- ---------------------------------------------------------------------------
-- Matching: a life-safety contradiction is never linked automatically
-- ---------------------------------------------------------------------------

create or replace function public.niriksha_match_report(p_report text) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  rep public.sanket_reports%rowtype;
  th jsonb := public.niriksha_thresholds();
  per_incident jsonb := '[]'::jsonb;
  link_count integer;
  best jsonb;
  decision text;
  rep_dataset text;
  contradicted boolean := false;
begin
  select * into rep from public.sanket_reports where id = p_report and origin_kind = 'user_submission';
  if not found then
    return pg_catalog.jsonb_build_object('decision', 'none', 'reason', 'report_not_found');
  end if;
  rep_dataset := public.ops_dataset_of(rep.simulation_run_id, rep.id, rep.summary);

  with pairs as (
    select m.incident_id, m.report_id as matched_report_id,
           public.niriksha_score_pair(rep.id, m.report_id, th) as s
    from public.niriksha_incident_reports m
    join public.sanket_reports other on other.id = m.report_id
    where m.ended_at is null
      and m.report_id <> rep.id
      and other.simulation_run_id is not distinct from rep.simulation_run_id
      -- Staging fixtures, simulations and live reports never join each other's incidents.
      and public.ops_dataset_of(other.simulation_run_id, other.id, other.summary) = rep_dataset
      and abs(extract(epoch from (other.created_at - rep.created_at))) <= (th ->> 'window_hours')::numeric * 3600
      and public.niriksha_incident_accepts_reports(m.incident_id)
  ), ranked as (
    select incident_id, matched_report_id, s,
           row_number() over (partition by incident_id order by
             case s ->> 'band' when 'link' then 3 when 'review' then 2 when 'possibly_related' then 1 else 0 end desc,
             (s ->> 'score')::numeric desc, matched_report_id) as rn
    from pairs
    where s ->> 'band' <> 'distinct'
  ), checked as (
    -- A would-be link that contradicts the incident on a life-safety fact goes to review.
    select incident_id, matched_report_id, s,
           case when s ->> 'band' = 'link' then public.niriksha_hard_conflicts(rep.id, incident_id) else '[]'::jsonb end as hard
    from ranked where rn = 1
  )
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'incidentId', incident_id, 'matchedReportId', matched_report_id,
      'band', case when jsonb_array_length(hard) > 0 then 'review' else s ->> 'band' end,
      'score', (s ->> 'score')::numeric, 'nonText', (s ->> 'nonText')::numeric, 'distanceKm', s -> 'distanceKm',
      'reasons', (s -> 'reasons') || coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb('conflicting details, kept for review: ' || (h ->> 'statement')))
                                               from pg_catalog.jsonb_array_elements(hard) h), '[]'::jsonb),
      'conflicts', hard)
    order by (s ->> 'score')::numeric desc, incident_id), '[]'::jsonb),
    bool_or(jsonb_array_length(hard) > 0)
  into per_incident, contradicted
  from checked;

  select count(*) into link_count from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'link';
  if link_count = 1 then
    decision := 'link';
    select c into best from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'link';
  elsif link_count > 1 then
    decision := 'review';   -- ambiguous: never link automatically
  elsif exists (select 1 from pg_catalog.jsonb_array_elements(per_incident) c where c ->> 'band' = 'review') then
    decision := 'review';
  else
    decision := 'new';
  end if;

  return pg_catalog.jsonb_build_object(
    'decision', decision,
    'incidentId', best ->> 'incidentId',
    'matchedReportId', best ->> 'matchedReportId',
    'score', best -> 'score',
    'reasons', coalesce(best -> 'reasons', '[]'::jsonb),
    'ambiguous', link_count > 1,
    'contradicted', coalesce(contradicted, false),
    'candidates', per_incident,
    'thresholds', th,
    'dataset', rep_dataset);
end;
$$;

-- ---------------------------------------------------------------------------
-- Staff access
-- ---------------------------------------------------------------------------

-- The comparison behind a match review.
create function public.niriksha_candidate_comparison(p_candidate_id bigint) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  cand public.niriksha_match_candidates%rowtype;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  select * into cand from public.niriksha_match_candidates where id = p_candidate_id;
  if not found then
    return null;
  end if;
  return public.niriksha_compare_reports(cand.report_id, cand.matched_report_id)
    || pg_catalog.jsonb_build_object('candidateId', cand.id, 'reportId', cand.report_id, 'matchedReportId', cand.matched_report_id,
         'incidentConflicts', public.niriksha_hard_conflicts(cand.report_id, cand.incident_id));
end;
$$;

alter table public.niriksha_incident_pictures owner to postgres;
alter function public.niriksha_count_difference(text, text, integer, text, integer, boolean) owner to postgres;
alter function public.niriksha_all_safe_phrase(text) owner to postgres;
alter function public.niriksha_compare_reports(text, text) owner to postgres;
alter function public.niriksha_hard_conflicts(text, text) owner to postgres;
alter function public.niriksha_build_incident_picture(text) owner to postgres;
alter function public.niriksha_record_picture(text, text) owner to postgres;
alter function public.niriksha_picture_on_membership() owner to postgres;
alter function public.niriksha_picture_on_verification() owner to postgres;
alter function public.niriksha_picture_on_candidate() owner to postgres;
alter function public.niriksha_match_report(text) owner to postgres;
alter function public.niriksha_candidate_comparison(bigint) owner to postgres;

revoke all on function public.niriksha_count_difference(text, text, integer, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.niriksha_all_safe_phrase(text) from public, anon, authenticated;
revoke all on function public.niriksha_compare_reports(text, text) from public, anon, authenticated;
revoke all on function public.niriksha_hard_conflicts(text, text) from public, anon, authenticated;
revoke all on function public.niriksha_build_incident_picture(text) from public, anon, authenticated;
revoke all on function public.niriksha_record_picture(text, text) from public, anon, authenticated;
revoke all on function public.niriksha_picture_on_membership() from public, anon, authenticated;
revoke all on function public.niriksha_picture_on_verification() from public, anon, authenticated;
revoke all on function public.niriksha_picture_on_candidate() from public, anon, authenticated;
revoke all on function public.niriksha_candidate_comparison(bigint) from public, anon;
grant execute on function public.niriksha_candidate_comparison(bigint) to authenticated;
grant execute on function public.niriksha_build_incident_picture(text) to service_role;

commit;

-- NIRIKSHA semantic comparison, step 1 (no model): domain vocabulary, stricter automatic links,
-- free-text contradictions and an explicit relationship for every compared pair.
--
-- Measured on tests/fixtures/niriksha-eval.json with scripts/niriksha-eval.mjs (before -> after
-- is reported with the change). Found by that evaluation: two vague reports close in place and
-- time were linked automatically on a single shared word. Now:
-- 1. niriksha_tokens maps flood-domain synonyms and local terms to one canonical word
--    (niriksha_term_map, e.g. devasthana/temple, pond/tank, shaale/school, santhe/market,
--    sethuve/bridge, masjid/mosque, kids/children, old people/elderly), merges common phrases
--    (bus stop/bus stand, upstairs/first floor) and strips plural and verb endings. Generic flood
--    words remain non-evidence. The old tokenizer stays as niriksha_tokens_v1 for comparison.
-- 2. An automatic link also needs at least two specific words in common; otherwise a pair close
--    in place and time goes to a person (reason recorded).
-- 3. niriksha_compare_reports also compares free text: water depth (two or more levels apart),
--    "nobody injured" against injuries, "building safe" against a collapse (all soft).
-- 4. niriksha_relationship(a, b): corroborating, contradicting, unrelated or insufficient_evidence,
--    with the score and reasons; shown with match reviews.
-- Similarity alone never merges reports, and the hard-contradiction gate is unchanged.
--
-- Forward-only. No record changes.
begin;

create table public.niriksha_term_map (
  term text primary key check (term = lower(term) and length(term) between 2 and 40),
  canonical text not null check (canonical = lower(canonical) and length(canonical) between 2 and 40),
  note text
);
alter table public.niriksha_term_map enable row level security;
create policy niriksha_term_map_staff_read on public.niriksha_term_map
  for select to authenticated using (public.has_active_role('helper') or public.has_active_role('admin'));
revoke all on public.niriksha_term_map from public, anon, authenticated;
grant select on public.niriksha_term_map to authenticated;

insert into public.niriksha_term_map (term, canonical, note) values
  ('devasthana', 'temple', 'Kannada'), ('devasthanam', 'temple', 'Kannada'), ('gudi', 'temple', 'Kannada'), ('mandir', 'temple', 'Hindi'), ('devalaya', 'temple', 'Kannada'),
  ('pond', 'tank', 'water body'), ('kere', 'tank', 'Kannada'), ('kola', 'tank', 'Tulu/Kannada'), ('pushkarini', 'tank', 'temple tank'),
  ('shaale', 'school', 'Kannada'), ('shale', 'school', 'Kannada'), ('shala', 'school', 'Kannada'),
  ('sethuve', 'bridge', 'Kannada'), ('setuve', 'bridge', 'Kannada'), ('culvert', 'bridge', 'small bridge'),
  ('aspatre', 'hospital', 'Kannada'), ('clinic', 'hospital', 'health centre'),
  ('santhe', 'market', 'Kannada'), ('sante', 'market', 'Kannada'), ('pete', 'market', 'Kannada'), ('bazaar', 'market', null), ('bazar', 'market', null),
  ('masjid', 'mosque', null), ('dargah', 'mosque', null),
  ('old', 'elderly', null), ('aged', 'elderly', null), ('senior', 'elderly', null), ('grandmother', 'elderly', null), ('grandfather', 'elderly', null),
  ('grandma', 'elderly', null), ('grandpa', 'elderly', null), ('ajji', 'elderly', 'Kannada'), ('ajja', 'elderly', 'Kannada'),
  ('kid', 'child', null), ('kids', 'child', null), ('children', 'child', null), ('baby', 'child', null), ('babies', 'child', null), ('infant', 'child', null), ('toddler', 'child', null),
  ('student', 'child', null),
  ('expecting', 'pregnant', null),
  ('wheelchair', 'disabled', null), ('bedridden', 'disabled', null), ('handicapped', 'disabled', null),
  ('upstair', 'upperfloor', null), ('upstairs', 'upperfloor', null),
  ('terrace', 'roof', null), ('rooftop', 'roof', null),
  ('jetty', 'harbour', null), ('wharf', 'harbour', null), ('port', 'harbour', null),
  ('fisherman', 'fishermen', null), ('fisher', 'fishermen', null),
  ('trader', 'shopkeeper', null), ('vendor', 'shopkeeper', null),
  ('passenger', 'passenger', null),
  ('inundated', 'flooded', 'generic'), ('submerged', 'flooded', 'generic'), ('waterlogged', 'flooded', 'generic'), ('overflowing', 'flooded', 'generic'),
  ('overflow', 'flooded', 'generic'), ('stranded', 'stuck', 'generic'), ('trapped', 'stuck', 'generic'), ('surrounded', 'stuck', 'generic'), ('cut', 'stuck', 'generic');

-- The previous tokenizer, kept for comparison.
create or replace function public.niriksha_tokens_v1(p_text text) returns text[]
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(array_agg(distinct w), '{}')
  from regexp_split_to_table(lower(coalesce(p_text, '')), '[^a-z0-9]+') as w
  where length(w) > 2 and w <> all (array[
    -- common words
    'the', 'and', 'for', 'with', 'our', 'are', 'was', 'were', 'has', 'have', 'had', 'near', 'from', 'this',
    'that', 'there', 'their', 'been', 'not', 'all', 'any', 'very', 'into', 'its', 'can', 'out', 'some', 'who',
    -- generic emergency words: never evidence that two reports describe the same incident
    'help', 'please', 'urgent', 'urgently', 'flood', 'floods', 'flooded', 'flooding', 'water', 'rising',
    'house', 'houses', 'home', 'stuck', 'emergency', 'rescue', 'need', 'needs', 'needed', 'people', 'area',
    -- simulation labels and default texts
    'simulated', 'simulation', 'sim', 'incident', 'real', 'report'])
$$;

create or replace function public.niriksha_tokens(p_text text) returns text[]
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  with phrases as (
    select pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(
      lower(coalesce(p_text, '')),
      'bus (stand|stop|station|shelter)', ' busstand ', 'g'),
      '(first|1st|second|2nd|upper|top) floor', ' upperfloor ', 'g'),
      'ground floor', ' groundfloor ', 'g'),
      'old (man|woman|men|women|people|person|couple)', ' elderly \1 ', 'g') as txt
  ), words as (
    select w from phrases, regexp_split_to_table(phrases.txt, '[^a-z0-9]+') as w where length(w) > 2
  ), stemmed as (
    select w, case
      when length(w) > 4 and w like '%ies' then left(w, -3) || 'y'
      when length(w) > 5 and w like '%ing' then left(w, -3)
      when length(w) > 4 and w like '%ed' and w not like '%eed' then left(w, -2)
      when length(w) > 4 and w like '%es' and w not like '%ses' then left(w, -2)
      when length(w) > 3 and w like '%s' and w not like '%ss' then left(w, -1)
      else w end as stem
    from words
  ), mapped as (
    select s.w, coalesce(m1.canonical, m2.canonical, s.stem) as c
    from stemmed s
    left join public.niriksha_term_map m1 on m1.term = s.w
    left join public.niriksha_term_map m2 on m2.term = s.stem
  )
  select coalesce(array_agg(distinct c), '{}')
  from mapped, (select array[
    -- common words
    'the', 'and', 'for', 'with', 'our', 'are', 'was', 'were', 'has', 'have', 'had', 'near', 'from', 'this',
    'that', 'there', 'their', 'been', 'not', 'all', 'any', 'very', 'into', 'its', 'can', 'out', 'some', 'who',
    'next', 'beside', 'close', 'around', 'inside', 'still', 'already', 'please', 'need', 'needs', 'needed', 'help',
    -- generic emergency words: never evidence that two reports describe the same incident
    'urgent', 'urgently', 'flood', 'flooded', 'flooding', 'water', 'rising', 'rise', 'house', 'home', 'stuck',
    'emergency', 'rescue', 'people', 'area', 'door', 'road', 'place', 'family', 'person', 'everyone', 'nobody',
    -- simulation labels and default texts
    'simulated', 'simulation', 'sim', 'incident', 'real', 'report', 'stg', 'staging', 'test'] as generic) g
  -- A generic word stays generic after stemming or mapping (e.g. "simulated", "rising").
  where length(c) > 2 and c <> all (g.generic) and w <> all (g.generic)
$$;

create or replace function public.niriksha_score_pair(p_a text, p_b text, p_thresholds jsonb default null) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  a public.sanket_reports%rowtype;
  b public.sanket_reports%rowtype;
  th jsonb := coalesce(p_thresholds, public.niriksha_thresholds());
  both_coords boolean;
  dist numeric;
  same_locality boolean;
  same_taluk boolean;
  hours numeric;
  ta text[];
  tb text[];
  overlap numeric := 0;
  shared integer := 0;
  s_dist numeric := 0;
  s_cat numeric := 0;
  s_time numeric := 0;
  s_text numeric := 0;
  non_text numeric;
  total numeric;
  compat text;
  block text;
  band text;
  reasons jsonb := '[]'::jsonb;
begin
  select * into a from public.sanket_reports where id = p_a;
  select * into b from public.sanket_reports where id = p_b;
  if a.id is null or b.id is null then
    return pg_catalog.jsonb_build_object('band', 'distinct', 'block', 'missing_report', 'score', 0);
  end if;

  both_coords := a.latitude is not null and b.latitude is not null;
  if both_coords then
    dist := round(public.agent_haversine_km(a.latitude, a.longitude, b.latitude, b.longitude)::numeric, 3);
  end if;
  same_locality := lower(btrim(a.locality)) = lower(btrim(b.locality)) and lower(btrim(a.district)) = lower(btrim(b.district));
  same_taluk := lower(btrim(a.taluk)) = lower(btrim(b.taluk)) and lower(btrim(a.district)) = lower(btrim(b.district));
  hours := round(abs(extract(epoch from (a.created_at - b.created_at)))::numeric / 3600, 2);
  compat := case when a.category = b.category then 'same'
    when public.niriksha_categories_compatible(a.category::text, b.category::text) then 'compatible'
    else 'incompatible' end;

  if a.simulation_run_id is distinct from b.simulation_run_id then
    block := 'different_simulation_scope';
  elsif hours > (th ->> 'window_hours')::numeric then
    block := 'outside_time_window';
  elsif both_coords and dist > (th ->> 'block_km')::numeric then
    block := 'too_far_apart';
  elsif a.latitude is null and b.latitude is null and not same_locality then
    block := 'different_localities';
  end if;

  if both_coords then
    s_dist := case when dist <= 0.5 then 0.35 when dist <= 1 then 0.30 when dist <= 2 then 0.22 when dist <= 5 then 0.10 else 0 end;
    reasons := reasons || pg_catalog.to_jsonb(dist || ' km apart (+' || s_dist || ')');
  elsif same_locality then
    s_dist := 0.20;
    reasons := reasons || pg_catalog.to_jsonb('same locality ' || a.locality || ', no shared coordinates (+0.20)');
  elsif same_taluk then
    s_dist := 0.05;
    reasons := reasons || pg_catalog.to_jsonb('same taluk ' || a.taluk || ', no shared coordinates (+0.05)');
  end if;

  s_cat := case compat when 'same' then 0.20 when 'compatible' then 0.10 else 0 end;
  reasons := reasons || pg_catalog.to_jsonb(compat || ' category: ' || a.category || ' / ' || b.category || ' (+' || s_cat || ')');

  s_time := case when hours <= 6 then 0.15 when hours <= 24 then 0.10 when hours <= 72 then 0.05 else 0 end;
  reasons := reasons || pg_catalog.to_jsonb(hours || ' h apart (+' || s_time || ')');

  ta := public.niriksha_tokens(a.summary || ' ' || a.details);
  tb := public.niriksha_tokens(b.summary || ' ' || b.details);
  if cardinality(ta) > 0 and cardinality(tb) > 0 then
    overlap := round(
      (select count(*) from unnest(ta) x where x = any(tb))::numeric /
      (select count(distinct y) from unnest(ta || tb) y), 3);
  end if;
  select count(*) into shared from unnest(ta) x where x = any(tb);
  s_text := round(least(overlap, 0.6) * 0.5, 3);
  reasons := reasons || pg_catalog.to_jsonb('specific-word overlap ' || overlap || ' (+' || s_text || ')');

  non_text := s_dist + s_cat + s_time;
  total := least(non_text + s_text, 1);

  if block is not null then
    band := 'distinct';
  elsif compat = 'incompatible' then
    band := case when both_coords and dist <= 0.5 and hours <= 6 then 'possibly_related' else 'distinct' end;
    block := 'incompatible_category';
  elsif total >= (th ->> 'link_min_score')::numeric
        and non_text >= (th ->> 'link_min_non_text')::numeric
        and both_coords and dist <= (th ->> 'link_max_km')::numeric
        and shared >= 2 then
    band := 'link';
  elsif total >= (th ->> 'link_min_score')::numeric and both_coords and dist <= (th ->> 'link_max_km')::numeric then
    -- Close in place and time, but fewer than two specific details in common: never linked automatically.
    band := 'review';
    reasons := reasons || pg_catalog.to_jsonb('only ' || shared || ' specific detail(s) in common; kept for a person to decide');
  elsif total >= (th ->> 'review_min_score')::numeric then
    band := 'review';
  else
    band := 'distinct';
  end if;

  return pg_catalog.jsonb_build_object(
    'band', band, 'block', block, 'score', round(total, 3), 'nonText', round(non_text, 3),
    'text', s_text, 'textOverlap', overlap, 'sharedTerms', shared, 'distanceKm', dist, 'hoursApart', hours,
    'category', compat, 'reasons', reasons, 'thresholds', th);
end;
$$;

create or replace function public.niriksha_compare_reports(p_a text, p_b text) returns jsonb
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
  depth_a text;
  depth_b text;
  levels text[] := array['ankle', 'knee', 'waist', 'chest', 'neck', 'head'];
  text_a text;
  text_b text;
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

  -- Free-text statements that disagree (fixed, quoted phrase lists).
  text_a := lower(coalesce(a.summary, '') || ' ' || coalesce(a.details, ''));
  text_b := lower(coalesce(b.summary, '') || ' ' || coalesce(b.details, ''));
  depth_a := (pg_catalog.regexp_match(text_a, '(ankle|knee|waist|chest|neck|head)[- ]?(deep|level|high)'))[1];
  depth_b := (pg_catalog.regexp_match(text_b, '(ankle|knee|waist|chest|neck|head)[- ]?(deep|level|high)'))[1];
  if depth_a is not null and depth_b is not null
     and abs(pg_catalog.array_position(levels, depth_a) - pg_catalog.array_position(levels, depth_b)) >= 2 then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'water level', 'severity', 'soft',
      'statement', 'Water level differs: ' || a.id || ' says ' || depth_a || '-deep, ' || b.id || ' says ' || depth_b || '-deep',
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', a.id, 'value', depth_a),
                                             pg_catalog.jsonb_build_object('reportId', b.id, 'value', depth_b)));
  end if;
  if (text_a ~ '(no one|nobody|no body) (is )?(injured|hurt)|no injuries' and (coalesce(b.reported_injuries_count, 0) > 0 or text_b ~ '\m(injured|bleeding|hurt|unconscious)\M'))
     or (text_b ~ '(no one|nobody|no body) (is )?(injured|hurt)|no injuries' and (coalesce(a.reported_injuries_count, 0) > 0 or text_a ~ '\m(injured|bleeding|hurt|unconscious)\M')) then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'injured people', 'severity', 'soft',
      'statement', 'One report says nobody is injured, the other reports injuries (' || a.id || ', ' || b.id || ')',
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', a.id, 'value', a.reported_injuries_count),
                                             pg_catalog.jsonb_build_object('reportId', b.id, 'value', b.reported_injuries_count)));
  end if;
  if (text_a ~ '(house|home|building) (is )?(safe|fine|intact|undamaged)' and text_b ~ '(house|home|building|wall|roof) (has )?(collapsed|caved in|fallen)')
     or (text_b ~ '(house|home|building) (is )?(safe|fine|intact|undamaged)' and text_a ~ '(house|home|building|wall|roof) (has )?(collapsed|caved in|fallen)') then
    conflicts := conflicts || pg_catalog.jsonb_build_object('field', 'structure', 'severity', 'soft',
      'statement', 'One report says the building is safe, the other reports a collapse (' || a.id || ', ' || b.id || ')',
      'values', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('reportId', a.id, 'value', null), pg_catalog.jsonb_build_object('reportId', b.id, 'value', null)));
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

create function public.niriksha_relationship(p_a text, p_b text) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  s jsonb := public.niriksha_score_pair(p_a, p_b);
  cmp jsonb := public.niriksha_compare_reports(p_a, p_b);
  shared integer := coalesce((s ->> 'sharedTerms')::integer, 0);
  specific_a integer;
  specific_b integer;
  plausibly_same boolean;
  relationship text;
  why text;
begin
  select cardinality(public.niriksha_tokens(r.summary || ' ' || coalesce(r.details, ''))) into specific_a from public.sanket_reports r where r.id = p_a;
  select cardinality(public.niriksha_tokens(r.summary || ' ' || coalesce(r.details, ''))) into specific_b from public.sanket_reports r where r.id = p_b;
  -- Conflicting facts only matter between reports that plausibly describe the same emergency.
  plausibly_same := s ->> 'band' = 'link' or (s ->> 'band' <> 'distinct' and shared >= 2);
  if s ->> 'band' = 'distinct' then
    relationship := 'unrelated';
    why := coalesce('Kept apart: ' || replace(s ->> 'block', '_', ' '), 'Too little in common');
  elsif plausibly_same and (cmp ->> 'hard')::integer > 0 then
    relationship := 'contradicting';
    why := 'Plausibly the same emergency (' || shared || ' specific details in common), but they contradict each other on a life-safety fact';
  elsif s ->> 'band' = 'link' then
    relationship := 'corroborating';
    why := 'Close in place and time with ' || shared || ' specific details in common';
  elsif least(coalesce(specific_a, 0), coalesce(specific_b, 0)) <= 2 then
    relationship := 'insufficient_evidence';
    why := 'At least one report is too general to tell; a person decides';
  elsif shared <= 1 then
    relationship := 'unrelated';
    why := 'Close by, but they describe different specifics (' || shared || ' detail in common); a person confirms';
  else
    relationship := 'insufficient_evidence';
    why := 'Possibly the same emergency, but not enough evidence to decide automatically; a person decides';
  end if;
  return pg_catalog.jsonb_build_object('relationship', relationship, 'why', why, 'score', s -> 'score',
    'sharedTerms', shared, 'distanceKm', s -> 'distanceKm', 'hoursApart', s -> 'hoursApart',
    'reasons', s -> 'reasons', 'conflicts', cmp -> 'conflicts', 'agreements', cmp -> 'agreements');
end;
$$;

create or replace function public.niriksha_candidate_comparison(p_candidate_id bigint) returns jsonb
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
         'incidentConflicts', public.niriksha_hard_conflicts(cand.report_id, cand.incident_id),
         'relationship', public.niriksha_relationship(cand.matched_report_id, cand.report_id));
end;
$$;

-- Report text for the worker's optional local similarity model (summary and details only; never
-- contact details). Service role only.
create function public.agent_report_texts(p_ids text[]) returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', r.id, 'text', r.summary || '. ' || coalesce(r.details, '')) order by r.id), '[]'::jsonb)
  from public.sanket_reports r where r.id = any(p_ids)
$$;

alter function public.agent_report_texts(text[]) owner to postgres;
revoke all on function public.agent_report_texts(text[]) from public, anon, authenticated;
grant execute on function public.agent_report_texts(text[]) to service_role;

alter table public.niriksha_term_map owner to postgres;
alter function public.niriksha_tokens_v1(text) owner to postgres;
alter function public.niriksha_relationship(text, text) owner to postgres;
revoke all on function public.niriksha_tokens_v1(text) from public, anon, authenticated;
revoke all on function public.niriksha_relationship(text, text) from public, anon, authenticated;

commit;

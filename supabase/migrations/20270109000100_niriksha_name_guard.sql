-- NIRIKSHA: two reports that name different people or places are never joined on their own.
--
-- Found by tests/scale-district-hour.test.mjs: 30 emergencies, 4 reports each, neighbours 0.8 km
-- apart. "Family of 2 trapped on the roof near the Ganapathi temple tank" and the same sentence about
-- "the Rao temple tank" passed every automatic-link rule (0.8 km, same category, same hour, many
-- shared words), so separate emergencies were merged, and a third one chained on.
--
-- Now an automatic link also needs the reports not to name different things: when both name someone
-- or somewhere (a capitalised word inside a sentence, other than common words) and no name is
-- shared, the pair goes to a person instead (band 'review'). This can only turn a link into a
-- review; it never links anything new. Names are read from Latin script only: Kannada script has no
-- capitals, so Kannada reports are unaffected (a known limit).
--
-- The same scale test gave 232 match reviews for 120 reports: neighbouring emergencies 1.6 to 5 km
-- apart scored just over the review line. A pair over the link distance apart that names different
-- things is now "possibly related" (shown, no decision asked) instead of a review. Contradictions
-- still always reach a person: they are decided before this branch.
--
-- Functions only: a new helper niriksha_proper_names, and niriksha_score_pair redefined, copied
-- verbatim from 20270108000100_niriksha_cross_type_review.sql except for the link and review branches.
-- No table, policy or row changes.
begin;

-- Capitalised words that are not the first word of a sentence, lower-cased, without common words
-- people capitalise for emphasis or as a place type.
create function public.niriksha_proper_names(p_text text) returns text[]
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(array_agg(distinct w order by w), '{}')
  from (
    select lower(pg_catalog.regexp_replace(word, '[^A-Za-z]', '', 'g')) as w, word
    from pg_catalog.regexp_split_to_table(coalesce(p_text, ''), '[.!?;:\n]+') as sentence,
         lateral unnest((pg_catalog.regexp_split_to_array(pg_catalog.btrim(sentence), '\s+'))[2:]) as word
  ) words
  where word ~ '^[A-Z][a-z]{2,}'
    and w <> all (array['the', 'and', 'please', 'help', 'urgent', 'emergency', 'sos', 'water', 'flood', 'flooding',
      'rain', 'road', 'house', 'home', 'temple', 'tank', 'school', 'college', 'bridge', 'river', 'lake', 'market', 'bus',
      'stand', 'station', 'hospital', 'church', 'mosque', 'hall', 'street', 'main', 'cross', 'near', 'family', 'people',
      'police', 'fire', 'ndrf', 'sdrf', 'rescue', 'team', 'boat', 'army', 'village', 'ward', 'taluk', 'district', 'nagar',
      'layout', 'colony', 'circle', 'junction', 'office', 'factory', 'mill', 'shop', 'hotel', 'centre', 'center', 'park',
      'north', 'south', 'east', 'west', 'old', 'new', 'big', 'small', 'today', 'now', 'sir', 'madam', 'god', 'kannada',
      'karnataka', 'india', 'udupi', 'mangalore', 'mangaluru', 'dakshina', 'uttara'])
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
  names_a text[];
  names_b text[];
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
  same_locality := public.niriksha_place_key(a.locality) = public.niriksha_place_key(b.locality) and lower(btrim(a.district)) = lower(btrim(b.district));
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
    reasons := reasons || pg_catalog.to_jsonb('same locality ' || a.locality
      || case when lower(btrim(a.locality)) <> lower(btrim(b.locality)) then ' (also written ' || b.locality || ')' else '' end || ', no shared coordinates (+0.20)');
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
    -- A different problem type is never linked automatically. But the same place, within six hours,
    -- with two or more specific details in common (a caller who first chose "Waterlogging", then
    -- "Medical" as things got worse) goes to a person to compare instead of being treated as unrelated.
    if hours <= 6 and shared >= 2
       and ((both_coords and dist <= (th ->> 'link_max_km')::numeric) or (not both_coords and same_locality)) then
      band := 'review';
      reasons := reasons || pg_catalog.to_jsonb('different problem type, but the same place and ' || shared
        || ' specific details in common; kept separate for a person to compare');
    else
      band := case when both_coords and dist <= 0.5 and hours <= 6 then 'possibly_related' else 'distinct' end;
    end if;
    block := 'incompatible_category';
  elsif total >= (th ->> 'link_min_score')::numeric
        and non_text >= (th ->> 'link_min_non_text')::numeric
        and both_coords and dist <= (th ->> 'link_max_km')::numeric
        and shared >= 2 then
    names_a := public.niriksha_proper_names(a.summary || '. ' || a.details);
    names_b := public.niriksha_proper_names(b.summary || '. ' || b.details);
    if cardinality(names_a) > 0 and cardinality(names_b) > 0 and not (names_a && names_b) then
      -- Each report names someone or somewhere and they share no name ("the Kamath house" against
      -- "the Rao house"): two places that look alike, or one place named two ways. A person decides.
      band := 'review';
      reasons := reasons || pg_catalog.to_jsonb('different names (' || array_to_string(names_a, ', ') || ' / '
        || array_to_string(names_b, ', ') || '); kept for a person to decide');
    else
      band := 'link';
    end if;
  elsif total >= (th ->> 'link_min_score')::numeric and both_coords and dist <= (th ->> 'link_max_km')::numeric then
    -- Close in place and time, but fewer than two specific details in common: never linked automatically.
    band := 'review';
    reasons := reasons || pg_catalog.to_jsonb('only ' || shared || ' specific detail(s) in common; kept for a person to decide');
  elsif total >= (th ->> 'review_min_score')::numeric then
    names_a := public.niriksha_proper_names(a.summary || '. ' || a.details);
    names_b := public.niriksha_proper_names(b.summary || '. ' || b.details);
    if both_coords and dist > (th ->> 'link_max_km')::numeric
       and cardinality(names_a) > 0 and cardinality(names_b) > 0 and not (names_a && names_b) then
      -- More than the link distance apart and naming different things: shown as possibly related,
      -- not put to the officer as a decision. A busy hour would otherwise bury the real reviews.
      band := 'possibly_related';
      reasons := reasons || pg_catalog.to_jsonb('different names (' || array_to_string(names_a, ', ') || ' / '
        || array_to_string(names_b, ', ') || ') and over ' || (th ->> 'link_max_km') || ' km apart; shown as possibly related');
    else
      band := 'review';
    end if;
  else
    band := 'distinct';
  end if;

  return pg_catalog.jsonb_build_object(
    'band', band, 'block', block, 'score', round(total, 3), 'nonText', round(non_text, 3),
    'text', s_text, 'textOverlap', overlap, 'sharedTerms', shared, 'distanceKm', dist, 'hoursApart', hours,
    'category', compat, 'reasons', reasons, 'thresholds', th);
end;
$$;

alter function public.niriksha_proper_names(text) owner to postgres;
alter function public.niriksha_score_pair(text, text, jsonb) owner to postgres;
revoke all on function public.niriksha_proper_names(text) from public, anon, authenticated;
revoke all on function public.niriksha_score_pair(text, text, jsonb) from public, anon, authenticated;

commit;

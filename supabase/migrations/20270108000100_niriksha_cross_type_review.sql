-- NIRIKSHA: reports about the same place that chose a different problem type.
--
-- Seen while filming on 2026-12-21 (SNK-0073, SNK-0074): a caller reported "Waterlogging", then
-- "Medical" for the same shop as the water rose. The two were treated as unrelated, so a second
-- team was proposed. Such a pair now goes to a person to compare (band 'review', never linked
-- automatically) when it is the same place, within six hours, with two or more specific details in
-- common. Everything else is unchanged.
--
-- Functions only: niriksha_score_pair is redefined, copied verbatim from
-- 20270107000100_demo_fixes.sql except for the incompatible-category branch. No table, policy or
-- row changes. Approval rules and automatic linking are unchanged.
begin;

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

alter function public.niriksha_score_pair(text, text, jsonb) owner to postgres;
revoke all on function public.niriksha_score_pair(text, text, jsonb) from public, anon, authenticated;

commit;

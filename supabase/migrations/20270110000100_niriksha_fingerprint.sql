-- NIRIKSHA Phase 1: a situation fingerprint for every report, a comparison per dimension, and
-- matching against the whole incident.
--
-- Found by 13 new labelled pairs in tests/fixtures/niriksha-pairs.mjs (pairs 48-60): three different
-- emergencies were joined automatically by the rules before this migration:
--   54 "family of five" against "old man alone", same temple tank, 80 m apart;
--   56 "thirty students" against "mother and baby", 400 m apart;
--   57 "Kamath family" against "Shetty family", same bridge. The name guard missed it because a
--      name at the start of a sentence is skipped (niriksha_proper_names).
--
-- Now:
-- 1. niriksha_fingerprint_extract reads what a report says about people (head count, size, alone,
--    household names, children, elderly, pregnant, disabled), the stage of the situation (water rising,
--    trapped, taken refuge higher up, being moved, safe) and a stated start time ("since morning").
--    Deterministic text rules, no language model. Stored per report in niriksha_report_fingerprints
--    as derived data with its extractor version; the report itself is never changed.
-- 2. niriksha_compare_dimensions compares two reports on place, time, people, stage, needs and text.
--    Each dimension says agrees, compatible, conflicts or unknown, with a reason. Unknown is never
--    counted as agreement.
-- 3. niriksha_score_pair now runs the previous rules (kept unchanged as niriksha_score_pair_v1) and
--    then the dimensions. A dimension can only make the result more careful:
--      - a would-be link with a people or stage conflict goes to a person instead;
--      - different household names ("Kamath family" / "Shetty family") send a would-be link to a person;
--      - two reports that clearly describe different households (one person alone against three or
--        more, or a family or couple against a group at least four times larger) are kept separate and
--        shown as possibly related, without asking the officer, unless they contradict each other on a
--        life-safety fact. A mistake here can cause a second team to go, never a hidden family.
--    No new automatic links: nothing is linked that the previous rules did not link.
-- 4. niriksha_match_report also compares a would-be link with the incident as a whole (its largest
--    head count, every household name, its latest stage), so a report cannot join an incident through
--    one similar report while contradicting the rest. Life-safety conflicts are now also checked for
--    "possibly related" candidates, so a contradiction always reaches a person.
--
-- Forward-only. One new table (derived data, staff read only), one trigger that only inserts into it,
-- functions. No existing row is changed. Existing reports get a fingerprint computed on demand.
begin;

-- ---------------------------------------------------------------------------
-- 1. Fingerprint
-- ---------------------------------------------------------------------------

-- "one" .. "hundred" and digits to an integer; null when the word is not a number.
create function public.niriksha_number_word(p text) returns integer
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select case
    when p ~ '^\d{1,4}$' then p::integer
    else (array[1,2,3,4,5,6,7,8,9,10,11,12,15,20,25,30,40,50,60,70,80,90,100])[
      array_position(array['one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve',
        'fifteen','twenty','twenty-five','thirty','forty','fifty','sixty','seventy','eighty','ninety','hundred'], lower(p))]
  end
$$;

-- Family or house names: a capitalised word directly before family / house / household / residence,
-- anywhere in the text (also at the start of a sentence). "Kamath family", "the Rao house".
create function public.niriksha_household_names(p_text text) returns text[]
language sql immutable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(array_agg(distinct lower(m[1]) order by lower(m[1])), '{}')
  from pg_catalog.regexp_matches(coalesce(p_text, ''), '\m([A-Z][a-z]{2,})\s+(?:family|house|household|residence|home)\M', 'g') m
  where lower(m[1]) <> all (array['the', 'our', 'their', 'his', 'her', 'my', 'this', 'that', 'one', 'two', 'three',
    'four', 'five', 'six', 'old', 'new', 'big', 'small', 'red', 'blue', 'green', 'white', 'yellow', 'grey', 'gray',
    'black', 'pink', 'brown', 'tiled', 'whole', 'entire', 'same', 'next', 'corner', 'main', 'last', 'first', 'poor',
    'joint', 'large', 'every', 'each', 'another', 'other', 'flooded', 'stranded', 'trapped'])
$$;

create function public.niriksha_fingerprint_extract(
  p_summary text, p_details text, p_trapped integer, p_needs text[], p_created_at timestamptz
) returns jsonb
language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  raw text := coalesce(p_summary, '') || '. ' || coalesce(p_details, '');
  t text := lower(raw);
  nums integer[];
  family_of integer;
  head integer;
  head_source text;
  alone boolean;
  size text;
  stage text := 'unknown';
  stage_rank integer := 0;
  since_label text;
  since_at timestamptz;
  m text[];
begin
  alone := t ~ '\malone\M' and t !~ '\mnot alone\M';

  -- Head count: the reported "people trapped" field first, then numbers written next to a people word.
  select array_agg(public.niriksha_number_word(x[1]))
    into nums
  from pg_catalog.regexp_matches(t,
    '\m(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|twenty-five|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\s+(?:[a-z]+\s+)?(?:people|persons|members|workers|students|passengers|children|kids|patients|families|men|women|fishermen|labourers|villagers|residents)\M', 'g') x;
  m := pg_catalog.regexp_match(t, '\mfamily of (\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\M');
  family_of := public.niriksha_number_word(m[1]);

  if p_trapped is not null and p_trapped > 0 then
    head := p_trapped; head_source := 'people trapped field';
  elsif family_of is not null then
    head := family_of; head_source := 'family of ' || family_of;
  elsif nums is not null and cardinality(array_remove(nums, null)) > 0 then
    select max(n) into head from unnest(nums) n;
    head_source := 'number in the text';
  elsif alone then
    head := 1; head_source := 'alone';
  elsif t ~ '\mcouple\M' or t ~ '\mmother and (baby|child|son|daughter)\M' then
    head := 2; head_source := 'couple or mother and child';
  end if;

  size := case
    when alone and coalesce(head, 1) <= 1 then 'one person alone'
    when head = 1 then 'one person'
    when head between 2 and 8 then 'household'
    when head >= 9 then 'group'
    when t ~ '\m(family|couple)\M' then 'household'
    else null end;

  -- Stage: safe is read first, so "nobody is trapped" is not read as trapped.
  if t ~ '(\mrescued\M|\mevacuated\M|\mall (are |is )?safe\M|\meveryone (is )?safe\M|\m(nobody|no one|noone) (is )?(inside|trapped|there)\M|\mhave (all )?left\M|\malready left\M|\mtaken to (the )?(camp|shelter|relief camp)\M|\mtook all\M)' then
    stage := 'safe'; stage_rank := 5;
  elsif t ~ '(\mmoving\M|\mshifting\M|\mbeing moved\M|\mevacuating\M)' then
    stage := 'being moved'; stage_rank := 4;
  elsif t ~ '(\mroof\M|\mrooftops?\M|\mterrace\M|\mupstairs\M|\mfirst floor\M|\mtop floor\M|\mon top\M|\mtree\M)' then
    stage := 'taken refuge higher up'; stage_rank := 3;
  elsif t ~ '(\mtrapped\M|\mstuck\M|\mstranded\M|\mcut off\M|\mcannot (get out|leave|walk|move)\M|\mholding on\M|\mclinging\M)' then
    stage := 'trapped'; stage_rank := 2;
  elsif t ~ '(\mwater (is )?(rising|entering|entered|inside)\M|\mflooded\M|\msubmerged\M|\m(knee|waist|ankle|chest) (deep|level)\M)' then
    stage := 'water rising'; stage_rank := 1;
  end if;

  -- Stated start time, resolved against when the report was sent (India time).
  m := pg_catalog.regexp_match(t, '\msince (early )?(morning|last night|yesterday|afternoon|evening|(\d{1,2}) ?(am|pm))\M');
  if m is not null then
    since_label := 'since ' || m[2];
    since_at := case
      when m[3] is not null then date_trunc('day', p_created_at at time zone 'Asia/Kolkata')
        + make_interval(hours => (m[3]::integer % 12) + case when m[4] = 'pm' then 12 else 0 end)
      when m[2] = 'morning' then date_trunc('day', p_created_at at time zone 'Asia/Kolkata') + interval '6 hours'
      when m[2] = 'afternoon' then date_trunc('day', p_created_at at time zone 'Asia/Kolkata') + interval '13 hours'
      when m[2] = 'evening' then date_trunc('day', p_created_at at time zone 'Asia/Kolkata') + interval '18 hours'
      when m[2] = 'last night' then date_trunc('day', p_created_at at time zone 'Asia/Kolkata') - interval '3 hours'
      when m[2] = 'yesterday' then date_trunc('day', p_created_at at time zone 'Asia/Kolkata') - interval '12 hours'
    end at time zone 'Asia/Kolkata';
  end if;

  return pg_catalog.jsonb_build_object(
    'version', 'niriksha-fingerprint-1',
    'people', pg_catalog.jsonb_build_object(
      'headCount', head, 'headCountSource', head_source, 'size', size, 'alone', alone,
      'householdNames', pg_catalog.to_jsonb(public.niriksha_household_names(raw)),
      'children', t ~ '\m(child|children|kids?|baby|babies|infant|students?|girls|boys)\M',
      'elderly', t ~ '\m(elderly|old (man|woman|lady|people|couple)|grandmother|grandfather|ajji|ajja|aged)\M',
      'pregnant', t ~ '\m(pregnant|expecting mother)\M',
      'disabled', t ~ '\m(wheelchair|bedridden|disabled|cannot walk|dialysis|paralysed|paralyzed)\M'),
    'stage', stage, 'stageRank', stage_rank,
    'growthWords', t ~ '\m(now|more|also|joined)\M',
    'householdWords', t ~ '\m(family|couple|mother and|father and|husband and wife|grandmother and|grandfather and)\M',
    'since', case when since_at is null then null else pg_catalog.jsonb_build_object('label', since_label, 'at', since_at) end,
    'needs', pg_catalog.to_jsonb(coalesce(p_needs, '{}')));
end;
$$;

create table public.niriksha_report_fingerprints (
  report_id text primary key references public.sanket_reports (id),
  extractor_version text not null,
  fingerprint jsonb not null,
  created_at timestamptz not null default now()
);
comment on table public.niriksha_report_fingerprints is
  'Derived from the report text by niriksha_fingerprint_extract. Never edits the report; append-only.';
alter table public.niriksha_report_fingerprints enable row level security;
create policy niriksha_report_fingerprints_staff_read on public.niriksha_report_fingerprints
  for select to authenticated using (public.has_active_role('helper') or public.has_active_role('admin'));
revoke all on public.niriksha_report_fingerprints from public, anon, authenticated;
grant select on public.niriksha_report_fingerprints to authenticated;

create function public.niriksha_fingerprint(p_report text) returns jsonb
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select f.fingerprint from public.niriksha_report_fingerprints f
      where f.report_id = p_report and f.extractor_version = 'niriksha-fingerprint-1'),
    (select public.niriksha_fingerprint_extract(r.summary, r.details, r.people_trapped_count, r.assistance_needs::text[], r.created_at)
       from public.sanket_reports r where r.id = p_report))
$$;

-- Writes the fingerprint when a citizen report arrives. A failure here never blocks the report.
create function public.niriksha_fingerprint_on_report() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  begin
    insert into public.niriksha_report_fingerprints (report_id, extractor_version, fingerprint)
    values (new.id, 'niriksha-fingerprint-1',
      public.niriksha_fingerprint_extract(new.summary, new.details, new.people_trapped_count, new.assistance_needs::text[], new.created_at))
    on conflict (report_id) do nothing;
  exception when others then
    raise warning 'niriksha fingerprint skipped for %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

create trigger niriksha_fingerprint_after_insert
  after insert on public.sanket_reports
  for each row when (new.origin_kind = 'user_submission')
  execute function public.niriksha_fingerprint_on_report();

create function public.niriksha_fingerprint_append_only() returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  raise exception 'niriksha_report_fingerprints is append-only' using errcode = '42501';
end;
$$;
create trigger niriksha_fingerprints_append_only
  before update or delete on public.niriksha_report_fingerprints
  for each row execute function public.niriksha_fingerprint_append_only();

-- ---------------------------------------------------------------------------
-- 2. People comparison and the per-dimension comparison
-- ---------------------------------------------------------------------------

-- Do two people descriptions describe different people? Returns null when they do not conflict, else
-- {kind, reason}. kind 'names': different household names (a person decides: a name can be a landmark).
-- kind 'makeup': one person alone against three or more, or a household against a group at least four
-- times larger. A number alone is never enough ("3 trapped" then "12 trapped" stays a soft disagreement).
-- p_later_growth: the later report says "now" / "more", so a larger count can mean more people arrived.
create function public.niriksha_people_conflict(p_a jsonb, p_b jsonb, p_later_growth boolean) returns jsonb
language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  ca integer := (p_a ->> 'headCount')::integer;
  cb integer := (p_b ->> 'headCount')::integer;
  na text[] := array(select pg_catalog.jsonb_array_elements_text(coalesce(p_a -> 'householdNames', '[]'::jsonb)));
  nb text[] := array(select pg_catalog.jsonb_array_elements_text(coalesce(p_b -> 'householdNames', '[]'::jsonb)));
  lo integer;
  hi integer;
begin
  if cardinality(na) > 0 and cardinality(nb) > 0 and not (na && nb) then
    return pg_catalog.jsonb_build_object('kind', 'names', 'reason', 'different households named (' || array_to_string(na, ', ') || ' / ' || array_to_string(nb, ', ') || ')');
  end if;
  if (p_a ->> 'alone')::boolean and cb >= 3 then
    return pg_catalog.jsonb_build_object('kind', 'makeup', 'reason', 'one person alone against ' || cb || ' people');
  end if;
  if (p_b ->> 'alone')::boolean and ca >= 3 then
    return pg_catalog.jsonb_build_object('kind', 'makeup', 'reason', ca || ' people against one person alone');
  end if;
  if ca is not null and cb is not null then
    lo := least(ca, cb); hi := greatest(ca, cb);
    if hi >= 8 and hi >= 4 * lo and not p_later_growth
       and coalesce(((case when ca <= cb then p_a else p_b end) ->> 'householdWords')::boolean, false) then
      return pg_catalog.jsonb_build_object('kind', 'makeup', 'reason', 'a household of ' || lo || ' against a group of ' || hi);
    end if;
  end if;
  return null;
end;
$$;

create function public.niriksha_compare_dimensions(p_a text, p_b text, p_pair jsonb) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  fa jsonb := public.niriksha_fingerprint(p_a);
  fb jsonb := public.niriksha_fingerprint(p_b);
  a_first boolean;
  later jsonb;
  dist numeric := (p_pair ->> 'distanceKm')::numeric;
  hours numeric := (p_pair ->> 'hoursApart')::numeric;
  shared integer := coalesce((p_pair ->> 'sharedTerms')::integer, 0);
  pa jsonb := fa -> 'people';
  pb jsonb := fb -> 'people';
  ca integer := (pa ->> 'headCount')::integer;
  cb integer := (pb ->> 'headCount')::integer;
  ra integer := coalesce((fa ->> 'stageRank')::integer, 0);
  rb integer := coalesce((fb ->> 'stageRank')::integer, 0);
  people_conflict jsonb;
  traits text[];
  needs_a text[] := array(select pg_catalog.jsonb_array_elements_text(coalesce(fa -> 'needs', '[]'::jsonb)));
  needs_b text[] := array(select pg_catalog.jsonb_array_elements_text(coalesce(fb -> 'needs', '[]'::jsonb)));
  place jsonb; tm jsonb; people jsonb; stage jsonb; needs jsonb; txt jsonb;
begin
  if fa is null or fb is null then
    return pg_catalog.jsonb_build_object('available', false);
  end if;
  select ra2.created_at <= rb2.created_at into a_first
  from public.sanket_reports ra2, public.sanket_reports rb2 where ra2.id = p_a and rb2.id = p_b;
  later := case when a_first then fb else fa end;

  place := case
    when dist is null then case when (p_pair -> 'reasons')::text like '%same locality%'
      then pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', 'same locality, no shared coordinates')
      else pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', 'no shared coordinates') end
    when dist <= 0.5 then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', dist || ' km apart')
    when dist <= 1 then pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', dist || ' km apart')
    else pg_catalog.jsonb_build_object('verdict', 'conflicts', 'reason', dist || ' km apart') end;

  tm := case
    when fa -> 'since' is not null and fb -> 'since' is not null
         and abs(extract(epoch from ((fa -> 'since' ->> 'at')::timestamptz - (fb -> 'since' ->> 'at')::timestamptz))) <= 3 * 3600
      then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', 'both say ' || (fa -> 'since' ->> 'label'))
    when hours <= 2 then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', hours || ' h apart')
    when hours <= 24 then pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', hours || ' h apart')
    else pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', hours || ' h apart') end;

  people_conflict := public.niriksha_people_conflict(fa -> 'people' || pg_catalog.jsonb_build_object('householdWords', fa -> 'householdWords'),
    fb -> 'people' || pg_catalog.jsonb_build_object('householdWords', fb -> 'householdWords'), coalesce((later ->> 'growthWords')::boolean, false));
  select array_agg(k) into traits from unnest(array['children', 'elderly', 'pregnant', 'disabled']) k
  where (pa ->> k)::boolean and (pb ->> k)::boolean;
  people := case
    when people_conflict is not null then pg_catalog.jsonb_build_object('verdict', 'conflicts', 'reason', people_conflict ->> 'reason', 'kind', people_conflict ->> 'kind')
    when ca is not null and ca = cb then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', 'both ' || ca || ' people')
    when traits is not null then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', 'both mention ' || array_to_string(traits, ', '))
    when ca is not null and cb is not null then pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', ca || ' then ' || cb || ' people')
    else pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', 'head count or makeup not stated in both') end;

  stage := case
    when ra = 0 or rb = 0 then pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', 'stage not stated in both')
    when ra = rb then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', 'both: ' || (fa ->> 'stage'))
    when (ra = 5) <> (rb = 5) then pg_catalog.jsonb_build_object('verdict', 'conflicts', 'reason',
      (fa ->> 'stage') || ' against ' || (fb ->> 'stage'))
    else pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason',
      case when (a_first and rb > ra) or (not a_first and ra > rb) then 'situation moved on: ' else 'different stage: ' end
      || case when a_first then (fa ->> 'stage') || ', then ' || (fb ->> 'stage') else (fb ->> 'stage') || ', then ' || (fa ->> 'stage') end) end;

  needs := case
    when cardinality(needs_a) = 0 or cardinality(needs_b) = 0 then pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', 'needs not stated in both')
    when needs_a && needs_b then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', 'shared need')
    else pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', 'different needs') end;

  txt := case
    when shared >= 2 then pg_catalog.jsonb_build_object('verdict', 'agrees', 'reason', shared || ' specific details in common')
    when shared = 1 then pg_catalog.jsonb_build_object('verdict', 'compatible', 'reason', '1 specific detail in common')
    else pg_catalog.jsonb_build_object('verdict', 'unknown', 'reason', 'no specific detail in common') end;

  return pg_catalog.jsonb_build_object('available', true, 'version', 'niriksha-dimensions-1',
    'place', place, 'time', tm, 'people', people, 'stage', stage, 'needs', needs, 'text', txt);
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Pair scoring: previous rules, then the dimensions (can only make the result more careful)
-- ---------------------------------------------------------------------------
alter function public.niriksha_score_pair(text, text, jsonb) rename to niriksha_score_pair_v1;

create function public.niriksha_score_pair(p_a text, p_b text, p_thresholds jsonb default null) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  s jsonb := public.niriksha_score_pair_v1(p_a, p_b, p_thresholds);
  band text := s ->> 'band';
  dims jsonb;
  hard integer;
  note text;
begin
  if band = 'distinct' then
    return s || pg_catalog.jsonb_build_object('algorithm', 'niriksha-dimensions-1');
  end if;
  dims := public.niriksha_compare_dimensions(p_a, p_b, s);
  if coalesce((dims ->> 'available')::boolean, false) then
    hard := coalesce((public.niriksha_compare_reports(p_a, p_b) ->> 'hard')::integer, 0);
    if dims -> 'people' ->> 'kind' = 'makeup' and band in ('link', 'review') and hard = 0 then
      -- Different households: kept separate and shown, not put to the officer as a decision.
      band := 'possibly_related';
      note := 'different people (' || (dims -> 'people' ->> 'reason') || '); kept separate, shown as possibly related';
    elsif dims -> 'people' ->> 'verdict' = 'conflicts' and band = 'link' then
      band := 'review';
      note := 'different people (' || (dims -> 'people' ->> 'reason') || ') and conflicting details; kept for a person to decide';
    elsif dims -> 'stage' ->> 'verdict' = 'conflicts' and band = 'link' then
      band := 'review';
      note := 'different situation (' || (dims -> 'stage' ->> 'reason') || '); kept for a person to decide';
    end if;
  end if;
  return s || pg_catalog.jsonb_build_object(
    'band', band, 'bandV1', s ->> 'band', 'dimensions', dims, 'algorithm', 'niriksha-dimensions-1',
    'reasons', (s -> 'reasons') || case when note is null then '[]'::jsonb else pg_catalog.jsonb_build_array(note) end);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. The incident as a whole
-- ---------------------------------------------------------------------------
create function public.niriksha_incident_profile(p_incident text) returns jsonb
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  with f as (
    select r.created_at, public.niriksha_fingerprint(m.report_id) as fp
    from public.niriksha_incident_reports m
    join public.sanket_reports r on r.id = m.report_id
    where m.incident_id = p_incident and m.ended_at is null
  )
  select pg_catalog.jsonb_build_object(
    'reports', count(*),
    'headCount', max((fp -> 'people' ->> 'headCount')::integer),
    'alone', bool_and(coalesce((fp -> 'people' ->> 'alone')::boolean, false)),
    'householdWords', bool_or(coalesce((fp ->> 'householdWords')::boolean, false)),
    'householdNames', coalesce((select pg_catalog.jsonb_agg(distinct n) from f f2,
       lateral pg_catalog.jsonb_array_elements_text(f2.fp -> 'people' -> 'householdNames') n), '[]'::jsonb),
    'latestStage', (select fp ->> 'stage' from f f3 where (f3.fp ->> 'stageRank')::integer > 0 order by f3.created_at desc limit 1))
  from f
$$;

-- People conflicts between a report and an incident's combined profile. Empty when none.
create function public.niriksha_profile_conflicts(p_report text, p_incident text) returns jsonb
language plpgsql stable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  fp jsonb := public.niriksha_fingerprint(p_report);
  prof jsonb := public.niriksha_incident_profile(p_incident);
  why jsonb;
begin
  if fp is null or prof is null or coalesce((prof ->> 'reports')::integer, 0) < 2 then
    return '[]'::jsonb;   -- a one-report incident is already compared pair-wise
  end if;
  why := public.niriksha_people_conflict(fp -> 'people' || pg_catalog.jsonb_build_object('householdWords', fp -> 'householdWords'), prof,
    coalesce((fp ->> 'growthWords')::boolean, false));
  if why is null then return '[]'::jsonb; end if;
  return pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('statement', (why ->> 'reason') || ' across the incident''s ' || (prof ->> 'reports') || ' reports'));
end;
$$;

-- Copied from 20270108000200_niriksha_review_conflicts.sql except: life-safety conflicts are checked for
-- possibly related candidates too, and a would-be link is also compared with the incident's profile.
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
    -- A would-be link, a review or a possibly related candidate that contradicts the incident on a
    -- life-safety fact goes to review, so a contradiction always reaches a person. A would-be link is
    -- also compared with the incident as a whole.
    select incident_id, matched_report_id, s,
           public.niriksha_hard_conflicts(rep.id, incident_id) as hard,
           case when s ->> 'band' = 'link' then public.niriksha_profile_conflicts(rep.id, incident_id) else '[]'::jsonb end as profile
    from ranked where rn = 1
  )
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'incidentId', incident_id, 'matchedReportId', matched_report_id,
      'band', case when jsonb_array_length(hard) > 0 or jsonb_array_length(profile) > 0 then 'review' else s ->> 'band' end,
      'score', (s ->> 'score')::numeric, 'nonText', (s ->> 'nonText')::numeric, 'distanceKm', s -> 'distanceKm',
      'dimensions', s -> 'dimensions',
      'reasons', (s -> 'reasons')
        || coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb('conflicting details, kept for review: ' || (h ->> 'statement')))
                     from pg_catalog.jsonb_array_elements(hard) h), '[]'::jsonb)
        || coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb('different from the incident as a whole, kept for review: ' || (p ->> 'statement')))
                     from pg_catalog.jsonb_array_elements(profile) p), '[]'::jsonb),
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
-- Ownership and grants: internal functions, callable only from other functions and triggers.
-- ---------------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'niriksha_number_word(text)', 'niriksha_household_names(text)',
    'niriksha_fingerprint_extract(text,text,integer,text[],timestamptz)', 'niriksha_fingerprint(text)',
    'niriksha_fingerprint_on_report()', 'niriksha_fingerprint_append_only()',
    'niriksha_people_conflict(jsonb,jsonb,boolean)', 'niriksha_compare_dimensions(text,text,jsonb)',
    'niriksha_score_pair(text,text,jsonb)', 'niriksha_incident_profile(text)',
    'niriksha_profile_conflicts(text,text)', 'niriksha_match_report(text)'
  ] loop
    execute format('alter function public.%s owner to postgres', fn);
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
  end loop;
end;
$$;

commit;

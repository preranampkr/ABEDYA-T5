-- TATPAR Phase 2: life-safety floors (medha-rules-v5).
--
-- Measured on the 60 labelled cases in tests/fixtures/tatpar-cases.mjs (docs/TATPAR-ACCURACY.md):
-- medha-rules-v4 under-triaged 15, all with life at risk. Changes:
--
-- 1. medha_life_floor(report): facts that set a minimum level whatever the points.
--    critical: people trapped with dangerous or rising water; someone in the water or swept away;
--              buried, or a collapse with people inside; unconscious, not breathing or bleeding
--              heavily; live wires in water with people present.
--    high:     people trapped; vulnerable people stranded; a serious injury; labour; dependence on
--              dialysis, oxygen or insulin; access cut off with people who need help; illness with
--              no road out.
--    Fixed English, transliterated Kannada and Kannada-script phrases; every match is quoted. No
--    model. Look-alikes ("trapped in traffic", "oxygen cylinder delivered", "bridge washed away"
--    without a person) do not count.
-- 2. medha_calculate_priority: the level is the higher of the points level and the highest floor of
--    this report or any report linked to it in the incident, shown as a "Life-safety floor" factor.
--    Reporter urgency 8/5/3/1 -> 4/3/2/1, and medium from 5 points (was 6) to match. Points for
--    people trapped grow with the number.
--
-- Functions only: no table, policy or existing row changes. Existing assessments keep their version
-- label; new reports and normal reassessments use v5. The rest of the function is copied verbatim
-- from 20270107000100_demo_fixes.sql.
begin;

create function public.medha_life_floor(p_report_id text)
returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  r public.sanket_reports%rowtype;
  body text;
  said jsonb;
  trapped text;
  water text;
  hit text;
  vulnerable text;
  needs_help boolean;
  serious text;
  sick text;
  access text;
  crit jsonb := '[]'::jsonb;
  high jsonb := '[]'::jsonb;
  persons constant text := '(people|persons?|someone|somebody|man|men|woman|women|boy|girl|child|children|kids?|son|daughter|father|mother|he|she|they|we|family|fishermen|villagers|passengers)';
begin
  select * into r from public.sanket_reports where id = p_report_id;
  if not found then return null; end if;
  body := replace(lower(coalesce(r.summary, '') || '. ' || coalesce(r.details, '')), chr(8217), '''');
  said := public.medha_people_in_text(r.summary, r.details);

  -- People trapped: a number in the form, words in English (not traffic), or Kannada.
  trapped := case
    when r.people_trapped_count > 0 then r.people_trapped_count || ' people reported trapped'
    when said ->> 'trapped' is not null and body !~ '\m(traffic|jam)\M' then '"' || (said ->> 'trapped') || '"'
  end;
  if trapped is null then
    hit := (pg_catalog.regexp_match(body, '(sikki ?(kond|hak|bid)[a-z]*|ಸಿಕ್ಕಿ[^ .,]*)'))[1];
    if hit is not null then trapped := '"' || hit || '" (trapped)'; end if;
  end if;
  water := (pg_catalog.regexp_match(body,
    '(((neck|chest|shoulder|waist)[- ](deep|level|high))|up to (the |his |her |their |my |our )?(neck|chest|waist|windows?|roof)|water (is |still |now )?(rising|increasing|going up|coming up)|rising water|roof level|above the (first|ground) floor|neeru (jaasti|jasti|hechch|hecch|eru)[a-z]*|ನೀರು (ಏರ|ಹೆಚ್ಚ)[^ .,]*)'))[1];

  -- critical
  if trapped is not null and water is not null then
    crit := crit || pg_catalog.to_jsonb(trapped || ' with "' || water || '"');
  end if;
  hit := coalesce(
    (pg_catalog.regexp_match(body, '((fell|fallen|swept|washed|slipped|jumped) (in)?to (the |a )?(river|canal|stream|sea|water|well|current|nala|drain|lake|pond))'))[1],
    (pg_catalog.regexp_match(body, '(\m' || persons || '\M[^.]{0,30}(swept away|washed away|in the water|drowning))'))[1],
    (pg_catalog.regexp_match(body, '(capsized|drowning|ko(ch|chh)i? ?(kond|hoda|hogid)[a-z]*|ಕೊಚ್ಚಿ[^ .,]*)'))[1]);
  if hit is not null then crit := crit || pg_catalog.to_jsonb('"' || hit || '" (in the water)'); end if;
  hit := (pg_catalog.regexp_match(body, '(buried|under the (debris|rubble)|trapped under)'))[1];
  if hit is null and (trapped is not null or body ~ '\m(inside|people in)\M') then
    hit := (pg_catalog.regexp_match(body, '((wall|house|roof|building|ceiling) (has )?(collapsed|caved in|fallen)|landslide|mudslide)'))[1];
  end if;
  if hit is not null then crit := crit || pg_catalog.to_jsonb('"' || hit || '" (collapse with people)'); end if;
  hit := (pg_catalog.regexp_match(body, '(unconscious|not breathing|stopped breathing|not responding|unresponsive|bleeding (heavily|badly|profusely)|heavy bleeding|(won''t|will not|does not|doesn''t) stop bleeding)'))[1];
  if hit is not null then crit := crit || pg_catalog.to_jsonb('"' || hit || '"'); end if;
  hit := (pg_catalog.regexp_match(body, '(live wires?|electric(al)? (wires?|lines?) (in|under) (the )?water|electrocut[a-z]*|sparking)'))[1];
  if hit is not null and body ~ 'water' and body ~ ('\m' || persons || '\M') then
    crit := crit || pg_catalog.to_jsonb('"' || hit || '" with people in the water');
  end if;

  -- high
  if trapped is not null and water is null then high := high || pg_catalog.to_jsonb(trapped); end if;
  vulnerable := case
    when r.vulnerable_people_count > 0 then r.vulnerable_people_count || ' vulnerable people reported'
    when said ->> 'vulnerable' is not null then '"' || (said ->> 'vulnerable') || '"'
    else '"' || (pg_catalog.regexp_match(body, '\m(ajji|ajja|makkalu|maguvu)\M|(ಅಜ್ಜಿ|ಅಜ್ಜ|ಮಕ್ಕಳು|ಮಗು)'))[1] || '"'
  end;
  needs_help := r.assistance_needs && array['rescue', 'evacuation', 'medical']::public.sanket_assistance_need[]
    or (body ~ '(stranded|stuck|cannot (leave|get out|reach)|can''t (leave|get out|reach)|cut off|alone|water (is )?(entering|coming in|inside)|flooded|under water|no road|daari illa|dari illa)'
        -- "we are all safe" cancels stranded-in-words (NIRIKSHA's list, plus first-person forms here)
        and public.niriksha_all_safe_phrase(body) is null
        and body !~ '(\m(we are|we''re|all of us are|everyone is|they are) (all |now )?safe\M|\msafe (upstairs|inside|at)\M|ella safe)');
  if vulnerable is not null and needs_help then high := high || pg_catalog.to_jsonb(vulnerable || ' who need help'); end if;
  serious := (pg_catalog.regexp_match(body, '(fractur[a-z]*|broken (leg|arm|bone|hip)|(cannot|can''t|unable to) walk|deep cut|bleeding a lot|head injury|chest pain|heart attack|snake ?bite)'))[1];
  if serious is not null then high := high || pg_catalog.to_jsonb('"' || serious || '" (serious injury or illness)'); end if;
  hit := (pg_catalog.regexp_match(body, '(in labou?r|labou?r pains?|contractions|due (this|next) week|about to deliver)'))[1];
  if hit is not null then high := high || pg_catalog.to_jsonb('"' || hit || '"'); end if;
  hit := (pg_catalog.regexp_match(body, '(dialysis|insulin|on oxygen|oxygen (support|concentrator)|(needs?|without|no|out of) [a-z ]{0,12}oxygen|ventilator)'))[1];
  if hit is not null then high := high || pg_catalog.to_jsonb('"' || hit || '" (depends on treatment)'); end if;
  sick := (pg_catalog.regexp_match(body, '(husharilla|hushar illa|jwara|ಹುಷಾರಿಲ್ಲ|fever|\msick\M|unwell)'))[1];
  access := (pg_catalog.regexp_match(body,
    '(road (is )?((completely|fully|totally) )?(blocked|cut off|washed away|under ?water|submerged)|no road access|cannot reach|can''t reach|bridge (is |has )?(been )?(collapsed|washed away|submerged|under water)|cut off|daari illa|dari illa|ದಾರಿ ಇಲ್ಲ)'))[1];
  if access is not null and (needs_help and (vulnerable is not null or serious is not null or sick is not null
      or r.assistance_needs && array['rescue', 'evacuation', 'medical']::public.sanket_assistance_need[])) then
    high := high || pg_catalog.to_jsonb('"' || access || '" with people who need help');
  elsif access is not null and sick is not null then
    high := high || pg_catalog.to_jsonb('"' || sick || '" and "' || access || '"');
  end if;

  if pg_catalog.jsonb_array_length(crit) > 0 then
    return pg_catalog.jsonb_build_object('level', 'critical', 'reasons', crit);
  elsif pg_catalog.jsonb_array_length(high) > 0 then
    return pg_catalog.jsonb_build_object('level', 'high', 'reasons', high);
  end if;
  return pg_catalog.jsonb_build_object('level', null, 'reasons', '[]'::jsonb);
end;
$$;
alter function public.medha_life_floor(text) owner to postgres;
revoke all on function public.medha_life_floor(text) from public, anon, authenticated;

create or replace function public.medha_calculate_priority(p_report_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  report_row public.sanket_reports%rowtype;
  factors jsonb := '[]'::jsonb;
  unknown_factors jsonb := '[]'::jsonb;
  urgency_score integer;
  assistance_score integer := 0;
  assistance_label text;
  score integer := 0;
  confidence integer := 100;
  elapsed_hours numeric;
  assessed_at timestamptz := pg_catalog.statement_timestamp();
  priority text;
  field_row record;
  field_confidence integer := 0;
  -- medha-rules-v3: incident context and report text
  inc_id text;
  pic jsonb;
  hard_conflicts integer := 0;
  soft_conflicts integer := 0;
  pending_contradicting integer := 0;
  conflict_penalty integer := 0;
  members integer := 1;
  linked record;
  report_text text;
  phrase text;
  said jsonb;
  review_reasons jsonb := '[]'::jsonb;
  -- medha-rules-v5: life-safety floors
  own_floor jsonb;
  member_floor jsonb;
  floor_level text;
  floor_reasons jsonb := '[]'::jsonb;
  floor_source text;
  points_priority text;
begin
  select * into report_row
  from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission';
  if not found then
    raise exception 'Operational SANKET report % not found', p_report_id;
  end if;

  -- medha-rules-v5: the reporter's urgency is a signal, not the decision (was 8 / 5 / 3 / 1).
  urgency_score := case report_row.urgency
    when 'critical' then 4
    when 'high' then 3
    when 'medium' then 2
    else 1
  end;
  factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
    'key', 'reported-urgency',
    'label', 'Reporter-selected urgency: ' || report_row.urgency::text,
    'points', urgency_score,
    'explanation', 'Self-reported urgency is included as a signal, not independently verified.'
  ));

  if report_row.report_type = 'sos' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'sos', 'label', 'SOS report', 'points', 2,
      'explanation', 'An SOS request indicates an immediate assistance request.'
    ));
  elsif report_row.report_type = 'assistance' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'assistance', 'label', 'Assistance request', 'points', 1,
      'explanation', 'A request for assistance contributes to the review score.'
    ));
  end if;

  select least(4, coalesce(sum(case need
    when 'rescue' then 2
    when 'medical' then 2
    when 'evacuation' then 2
    when 'shelter' then 1
    when 'transport' then 1
    when 'food_water' then 1
    else 0
  end), 0)), pg_catalog.string_agg(need::text, ', ')
  into assistance_score, assistance_label
  from pg_catalog.unnest(report_row.assistance_needs) as needs(need);

  if assistance_score > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'assistance-needs',
      'label', 'Critical assistance needs reported',
      'points', assistance_score,
      'explanation', 'Selected assistance needs: ' || assistance_label || '.'
    ));
  end if;

  if report_row.reported_injuries_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Reported injuries');
  elsif report_row.reported_injuries_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'injuries',
      'label', report_row.reported_injuries_count || ' reported injuries',
      'points', 4,
      'explanation', 'Injuries were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.people_trapped_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('People trapped');
  elsif report_row.people_trapped_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'trapped',
      'label', report_row.people_trapped_count || ' people reported trapped',
      -- medha-rules-v5: more people trapped, more points (1: 5, 2-4: 6, 5-19: 7, 20 or more: 9).
      'points', case when report_row.people_trapped_count >= 20 then 9 when report_row.people_trapped_count >= 5 then 7
                     when report_row.people_trapped_count >= 2 then 6 else 5 end,
      'explanation', 'People trapped were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.vulnerable_people_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Vulnerable people');
  elsif report_row.vulnerable_people_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'vulnerable-people',
      'label', report_row.vulnerable_people_count || ' vulnerable people reported',
      'points', 3,
      'explanation', 'Vulnerable people were explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.people_affected_count is null then
    unknown_factors := unknown_factors || pg_catalog.jsonb_build_array('Number of people affected');
  elsif report_row.people_affected_count > 0 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'people-affected',
      'label', report_row.people_affected_count || ' people affected',
      'points', least(3, ceil(report_row.people_affected_count / 10.0)::integer),
      'explanation', 'Affected-person count was explicitly reported in the submitted report.'
    ));
  end if;

  if report_row.verification_status <> 'verified' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'verification',
      'label', 'Report is ' || report_row.verification_status::text,
      'points', 0,
      'explanation', 'Verification status reduces confidence and requires human review; it does not lower reported risk.'
    ));
  end if;

  elapsed_hours := greatest(0, pg_catalog.date_part('epoch', assessed_at - report_row.created_at) / 3600);
  if report_row.status not in ('resolved', 'closed') and elapsed_hours >= 6 then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'unresolved-age',
      'label', 'Unresolved for ' || floor(elapsed_hours)::integer || ' hours',
      'points', case when elapsed_hours >= 24 then 2 else 1 end,
      'explanation', 'Time since submission is a review signal; it does not change SANKET status.'
    ));
  end if;

  -- Field evidence (medha-rules-v2): the latest status a responder reported on this report's
  -- active dispatch. Only an active order counts; a resolved or reassigned order's reports are history.
  select f.status, f.note, f.actor_label, f.created_at into field_row
  from public.ops_field_reports f
  join public.sena_dispatch_orders o on o.id = f.order_id
  where f.incident_id = report_row.id and f.status is not null
    and o.status not in ('resolved', 'reassigned', 'cancelled')
  order by f.created_at desc, f.id desc
  limit 1;
  if field_row.status = 'blocked' then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'field-blocked',
      'label', 'Response team blocked: ' || left(coalesce(field_row.note, 'no note'), 160),
      'points', 3,
      'explanation', 'Reported by ' || coalesce(field_row.actor_label, 'a responder') || ' at '
        || pg_catalog.to_char(field_row.created_at at time zone 'Asia/Kolkata', 'HH24:MI') || ' IST: the team cannot reach the location, so the people reported are still waiting.',
      'source', 'field_report'
    ));
  elsif field_row.status = 'on_scene' then
    field_confidence := 10;
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'field-on-scene',
      'label', 'Responder on scene' || coalesce(': ' || left(field_row.note, 160), ''),
      'points', 0,
      'explanation', 'Reported by ' || coalesce(field_row.actor_label, 'a responder') || ' at '
        || pg_catalog.to_char(field_row.created_at at time zone 'Asia/Kolkata', 'HH24:MI') || ' IST: the situation was seen in person, which raises confidence, not the reported risk.',
      'source', 'field_report'
    ));
  end if;

  -- Incident context (medha-rules-v3): NIRIKSHA's latest picture of the report's incident.
  select m.incident_id into inc_id from public.niriksha_incident_reports m where m.report_id = report_row.id and m.ended_at is null;
  if inc_id is not null then
    select p.picture into pic from public.niriksha_incident_pictures p where p.incident_id = inc_id order by p.id desc limit 1;
    select count(*) into members from public.niriksha_incident_reports m where m.incident_id = inc_id and m.ended_at is null;
    if pic is not null then
      select count(*) filter (where c ->> 'severity' = 'hard'), count(*) filter (where c ->> 'severity' = 'soft')
      into hard_conflicts, soft_conflicts from pg_catalog.jsonb_array_elements(coalesce(pic -> 'conflicts', '[]'::jsonb)) c;
      select count(*) into pending_contradicting from pg_catalog.jsonb_array_elements(coalesce(pic -> 'pendingReviews', '[]'::jsonb)) p
      where (p ->> 'contradicts')::boolean;
    end if;
    if hard_conflicts + soft_conflicts + pending_contradicting > 0 then
      conflict_penalty := 15 * least(hard_conflicts, 2) + 5 * least(soft_conflicts, 2) + 10 * least(pending_contradicting, 1);
      factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'key', 'niriksha-conflicts',
        'label', 'Reports about this incident disagree (' || hard_conflicts || ' contradiction(s), ' || soft_conflicts || ' disagreement(s)'
          || case when pending_contradicting > 0 then ', and a contradicting report waits for review' else '' end || ')',
        'points', 0,
        'explanation', 'From NIRIKSHA''s comparison of ' || inc_id || '. Conflicting evidence lowers confidence by ' || conflict_penalty
          || ' points and asks a person to check; it does not lower the reported risk.',
        'source', 'niriksha'));
    end if;

    -- People at risk across linked reports: the highest count any report gives (never a sum),
    -- counted when this report gives none, with every report's value shown when they differ.
    if members > 1 then
      for linked in
        select 'people trapped' as what, 'linked-people-trapped' as key, 5 as pts, max(r.people_trapped_count) as top,
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.people_trapped_count::text, 'not stated'), ', ' order by r.id) as values_text,
               count(distinct r.people_trapped_count) filter (where r.people_trapped_count is not null) as distinct_values,
               report_row.people_trapped_count as own
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
        union all
        select 'injured people', 'linked-injuries', 4, max(r.reported_injuries_count),
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.reported_injuries_count::text, 'not stated'), ', ' order by r.id),
               count(distinct r.reported_injuries_count) filter (where r.reported_injuries_count is not null), report_row.reported_injuries_count
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
        union all
        select 'vulnerable people', 'linked-vulnerable', 3, max(r.vulnerable_people_count),
               pg_catalog.string_agg(r.id || ': ' || coalesce(r.vulnerable_people_count::text, 'not stated'), ', ' order by r.id),
               count(distinct r.vulnerable_people_count) filter (where r.vulnerable_people_count is not null), report_row.vulnerable_people_count
        from public.niriksha_incident_reports m join public.sanket_reports r on r.id = m.report_id
        where m.incident_id = inc_id and m.ended_at is null
      loop
        if coalesce(linked.top, 0) > 0 and coalesce(linked.own, 0) = 0 then
          factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'key', linked.key,
            'label', 'Up to ' || linked.top || ' ' || linked.what || ' reported in linked reports',
            'points', linked.pts,
            'explanation', 'Reports in ' || inc_id || ' say: ' || linked.values_text || '. The highest is used, never a sum'
              || case when linked.distinct_values > 1 then '; the reports disagree, so this needs checking' else '' end || '.',
            'source', 'linked_reports'));
        end if;
      end loop;
    end if;
  end if;

  -- Access and infrastructure stated in the report text (fixed, explained phrases).
  report_text := lower(coalesce(report_row.summary, '') || ' ' || coalesce(report_row.details, ''));
  phrase := (pg_catalog.regexp_match(report_text, '(road (is )?((completely|fully|totally) )?(blocked|cut off|washed away|under ?water|submerged)|no road access|cannot reach|can''t reach|bridge (has )?(collapsed|washed away|submerged|under water)|cut off from)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'access-cut-off',
      'label', 'Access reported cut off', 'points', 2,
      'explanation', 'The report says "' || phrase || '": responders may need boats or another route.', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '((wall|house|roof|building|ceiling) (has )?(collapsed|caved in|fallen)|landslide|mudslide|cracks? in the (wall|house|building))'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'structural-damage',
      'label', 'Structural damage or landslide reported', 'points', 3,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '(live wires?|electric(al)? (wires?|lines?) (in|under) (the )?water|electrocut[a-z]*|sparking)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'electrical-hazard',
      'label', 'Electrical hazard reported', 'points', 2,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;
  phrase := (pg_catalog.regexp_match(report_text, '((neck|chest|shoulder)[- ]deep|water (is )?rising (fast|quickly|rapidly)|roof level|above the (first|ground) floor)'))[1];
  if phrase is not null then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'dangerous-water',
      'label', 'Dangerous water level reported', 'points', 2,
      'explanation', 'The report says "' || phrase || '".', 'source', 'report_text'));
  end if;

  -- People at risk stated only in words (medha-rules-v4). A number in the form, or one from a
  -- linked report, always wins; the count itself stays unknown, so confidence is not raised.
  said := public.medha_people_in_text(report_row.summary, report_row.details);
  if report_row.people_trapped_count is null and said ->> 'trapped' is not null
     and not factors @> '[{"key": "linked-people-trapped"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'trapped-text',
      'label', 'People described as trapped', 'points', 5,
      'explanation', 'The report says "' || (said ->> 'trapped') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;
  if report_row.reported_injuries_count is null and said ->> 'injured' is not null
     and not factors @> '[{"key": "linked-injuries"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'injuries-text',
      'label', 'Injury or medical danger described', 'points', 4,
      'explanation', 'The report says "' || (said ->> 'injured') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;
  if report_row.vulnerable_people_count is null and said ->> 'vulnerable' is not null
     and not factors @> '[{"key": "linked-vulnerable"}]'::jsonb then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'vulnerable-text',
      'label', 'Vulnerable people described', 'points', 3,
      'explanation', 'The report says "' || (said ->> 'vulnerable') || '". No number was entered; confirm how many.', 'source', 'report_text'));
  end if;

  select coalesce(sum((factor ->> 'points')::integer), 0)
  into score
  from pg_catalog.jsonb_array_elements(factors) as entries(factor);

  -- medha-rules-v5: medium from 5 points (was 6), because medium urgency now gives 2 points (was 3).
  points_priority := case
    when score >= 15 then 'critical'
    when score >= 10 then 'high'
    when score >= 5 then 'medium'
    else 'low'
  end;
  priority := points_priority;

  -- Life-safety floors (medha-rules-v5): facts that set a minimum level whatever the points, from
  -- this report or from any report linked to it in the same incident. A floor only ever raises.
  own_floor := public.medha_life_floor(report_row.id);
  floor_level := own_floor ->> 'level';
  floor_reasons := coalesce(own_floor -> 'reasons', '[]'::jsonb);
  if inc_id is not null and members > 1 then
    for linked in
      select m.report_id from public.niriksha_incident_reports m
      where m.incident_id = inc_id and m.ended_at is null and m.report_id <> report_row.id order by m.report_id
    loop
      member_floor := public.medha_life_floor(linked.report_id);
      if member_floor ->> 'level' is not null
         and coalesce(public.niriksha_priority_rank(member_floor ->> 'level'), 0) > coalesce(public.niriksha_priority_rank(floor_level), 0) then
        floor_level := member_floor ->> 'level';
        floor_reasons := member_floor -> 'reasons';
        floor_source := linked.report_id;
      end if;
    end loop;
  end if;
  if floor_level is not null and public.niriksha_priority_rank(floor_level) > public.niriksha_priority_rank(points_priority) then
    priority := floor_level;
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'life-safety-floor',
      'label', 'Life-safety floor: at least ' || floor_level,
      'points', 0,
      'explanation', 'Raised from ' || points_priority || ' (score ' || score || ') to ' || floor_level || ' because '
        || case when floor_source is not null then 'linked report ' || floor_source || ' says: ' else 'the report says: ' end
        || (select string_agg(x, '; ') from pg_catalog.jsonb_array_elements_text(floor_reasons) x)
        || '. A floor never lowers a priority; a person can still override it.',
      'source', case when floor_source is not null then 'linked_reports' else 'report' end));
  end if;
  confidence := least(100, greatest(
    20,
    100
      - conflict_penalty
      - pg_catalog.jsonb_array_length(unknown_factors)::integer * 8
      - case when report_row.verification_status = 'verified' then 0 else 15 end
      - case when report_row.latitude is not null and report_row.longitude is not null then 0 else 10 end
  ) + field_confidence);

  if hard_conflicts > 0 then review_reasons := review_reasons || pg_catalog.to_jsonb('Reports about this incident contradict each other'::text); end if;
  if pending_contradicting > 0 then review_reasons := review_reasons || pg_catalog.to_jsonb('A contradicting report is waiting for a match review'::text); end if;
  if confidence < 50 then review_reasons := review_reasons || pg_catalog.to_jsonb(('Confidence is low (' || confidence || '%)')::text); end if;
  if report_row.verification_status = 'disputed' then review_reasons := review_reasons || pg_catalog.to_jsonb('The report is disputed'::text); end if;

  return pg_catalog.jsonb_build_object(
    'priority', priority,
    'score', score,
    'confidence', confidence / 100.0,
    'factors', factors,
    'unknownFactors', unknown_factors,
    'assessedAt', assessed_at,
    'algorithmVersion', 'medha-rules-v5',
    'reviewRequired', jsonb_array_length(review_reasons) > 0,
    'reviewReasons', review_reasons
  );
end;
$$;

commit;

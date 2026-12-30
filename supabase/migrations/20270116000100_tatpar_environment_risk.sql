-- TATPAR Phase 3: environmental risk near a report (medha-rules-v6).
--
-- v5 ignored NIRIKSHA's environmental risk. Now, when an OBSERVED river or rain reading within 5 km of
-- the report's GPS was scored high or severe in the last 6 hours (same dataset), the worst such reading
-- becomes one explained factor:
--   severe +3, high +2;
--   severe with people who asked for evacuation or rescue (or are trapped): at least high;
--   not counted for a report about a place only (no needs, no people) or one that says everyone is safe.
-- Model estimates (never above moderate) and observed risk for a report without GPS are shown as
-- context with 0 points. It never lowers a priority, and dispatch still needs a person.
-- Measured on the main cases and on held-out cases written before the rules (docs/TATPAR-ACCURACY.md).
--
-- Forward-only: replaces one function; no table and no stored row changes. Existing assessments keep
-- their algorithm version until they are reassessed.

begin;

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
  -- medha-rules-v6: environmental risk near the report
  env record;
  env_context record;
  env_points integer := 0;
  env_floor boolean := false;
  env_excluded text;
  env_label text;
  env_found boolean := false;
  env_now timestamptz := pg_catalog.statement_timestamp();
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

  -- Environmental risk near the report (medha-rules-v6). Only an observed reading counts (a river gauge
  -- or a rain gauge; model estimates never pass moderate), within 5 km of the report's GPS, assessed in
  -- the last 6 hours, from the same dataset. The worst one nearby is used; readings are never summed.
  -- It adds points and, when severe and people need evacuation or rescue, sets a high floor below.
  -- It never lowers anything and never dispatches. Other nearby readings are shown with 0 points.
  if report_row.latitude is not null and report_row.longitude is not null then
    select ra.level, ra.assessed_at, o.source, coalesce(o.metrics ->> 'place', o.source) as place,
           round(public.agent_haversine_km(report_row.latitude, report_row.longitude, o.latitude, o.longitude)::numeric, 1) as km
      into env
    from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
    where ra.simulation_run_id is not distinct from report_row.simulation_run_id
      and o.kind = 'observed' and ra.level in ('high', 'severe')
      and ra.assessed_at >= env_now - interval '6 hours' and o.observed_at >= env_now - interval '6 hours'
      and o.latitude is not null and o.longitude is not null
      and public.agent_haversine_km(report_row.latitude, report_row.longitude, o.latitude, o.longitude) <= 5
    order by array_position(array['high', 'severe'], ra.level) desc, ra.assessed_at desc
    limit 1;
    env_found := found;
  end if;
  if env_found then
    env_label := initcap(env.level) || ' river and rain risk ' || env.km || ' km away';
    if report_row.report_type::text = 'incident' and coalesce(array_length(report_row.assistance_needs, 1), 0) = 0
       and coalesce(report_row.people_trapped_count, 0) = 0 and coalesce(report_row.reported_injuries_count, 0) = 0
       and coalesce(report_row.vulnerable_people_count, 0) = 0 then
      env_excluded := 'the report describes a place, not people who need help';
    elsif public.niriksha_all_safe_phrase(lower(coalesce(report_row.summary, '') || ' ' || coalesce(report_row.details, ''))) is not null
       or lower(coalesce(report_row.summary, '') || ' ' || coalesce(report_row.details, '')) ~ '(\m(everyone|everybody|all of us|we are all|we''re all|we are|all are|all) (is |are )?(now )?(safe|fine|okay|ok|well)\M|ella safe|ellaru surakshita|ಎಲ್ಲರೂ ಸುರಕ್ಷಿತ)' then
      env_excluded := 'the report says everyone is safe';
    end if;
    if env_excluded is null then
      env_points := case env.level when 'severe' then 3 else 2 end;
      env_floor := env.level = 'severe' and (report_row.assistance_needs::text[] && array['evacuation', 'rescue']::text[]
                                               or coalesce(report_row.people_trapped_count, 0) > 0);
    end if;
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'environmental-risk',
      'label', env_label,
      'points', env_points,
      'explanation', 'NIRIKSHA scored ' || env.place || ' (' || env.source || ') ' || env.level || ' '
        || greatest(0, round(pg_catalog.date_part('epoch', env_now - env.assessed_at) / 60))::integer || ' min ago, '
        || env.km || ' km from this report (observed, not a forecast). '
        || case when env_excluded is not null then 'Not counted: ' || env_excluded || '.'
                else 'It can raise the priority; it never sends a team on its own.' end,
      'source', 'environment'));
  else
    -- Context only (0 points): a model estimate nearby, or observed risk in the district when the report has no GPS.
    select ra.level, ra.assessed_at, o.kind, o.source, coalesce(o.metrics ->> 'place', o.source) as place,
           case when report_row.latitude is not null and o.latitude is not null
                then round(public.agent_haversine_km(report_row.latitude, report_row.longitude, o.latitude, o.longitude)::numeric, 1) end as km
      into env_context
    from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
    where ra.simulation_run_id is not distinct from report_row.simulation_run_id
      and ra.level in ('moderate', 'high', 'severe')
      and ra.assessed_at >= env_now - interval '6 hours'
      and ((report_row.latitude is null and lower(o.district) = lower(report_row.district) and o.kind = 'observed' and ra.level in ('high', 'severe'))
        or (report_row.latitude is not null and o.kind = 'model_estimate' and o.latitude is not null
            and public.agent_haversine_km(report_row.latitude, report_row.longitude, o.latitude, o.longitude) <= 5))
    order by array_position(array['moderate', 'high', 'severe'], ra.level) desc, ra.assessed_at desc
    limit 1;
    if found then
      factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'key', 'environmental-risk-context',
        'label', initcap(env_context.level) || ' risk nearby (context only)',
        'points', 0,
        'explanation', case when env_context.kind = 'model_estimate'
          then 'A model estimate for ' || env_context.place || ' ' || coalesce(env_context.km || ' km away', 'nearby') || ' is ' || env_context.level
               || '. Model estimates and forecasts are context only and never change the score.'
          else 'NIRIKSHA recorded ' || env_context.level || ' risk at ' || env_context.place || ' in ' || report_row.district
               || ', but this report has no GPS, so its distance is unknown and it does not count. Confirm where the people are.' end,
        'source', 'environment'));
    end if;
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
  -- Environmental floor (medha-rules-v6): severe observed risk nearby and people who need evacuation
  -- or rescue (or are trapped): at least high. Only raises.
  if env_floor and public.niriksha_priority_rank('high') > public.niriksha_priority_rank(priority) then
    factors := factors || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'environmental-floor',
      'label', 'Environmental floor: at least high',
      'points', 0,
      'explanation', 'Raised from ' || priority || ' (score ' || score || ') to high because people asked for '
        || case when coalesce(report_row.people_trapped_count, 0) > 0 then 'rescue (reported trapped)'
                else array_to_string(array(select x::text from unnest(report_row.assistance_needs) x where x::text in ('evacuation', 'rescue')), ' and ') end
        || ' with severe observed river and rain risk ' || env.km || ' km away. A floor never lowers a priority; a person can still override it.',
      'source', 'environment'));
    priority := 'high';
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
    'algorithmVersion', 'medha-rules-v6',
    'reviewRequired', jsonb_array_length(review_reasons) > 0,
    'reviewReasons', review_reasons
  );
end;
$$;

-- Reassessment when risk rises: TATPAR now also receives risk.assessed. For an observed high or severe
-- reading it asks for the open citizen reports within 5 km (same dataset, nearest first), previews
-- each and proposes a reassessment only where the priority would change, at most 20 per reading.
insert into public.agent_routes (event_type, agent) values ('risk.assessed', 'TATPAR') on conflict do nothing;

create function public.agent_reports_near_risk(p_risk_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  select ra.id, ra.level, ra.simulation_run_id, o.kind, o.latitude, o.longitude, o.source, coalesce(o.metrics ->> 'place', o.source) as place
    into r
  from public.niriksha_risk_assessments ra join public.niriksha_observations o on o.id = ra.observation_id
  where ra.id = p_risk_id;
  if not found then
    return null;
  end if;
  return pg_catalog.jsonb_build_object(
    'riskId', r.id, 'level', r.level, 'kind', r.kind, 'place', r.place, 'source', r.source,
    'counts', r.kind = 'observed' and r.level in ('high', 'severe') and r.latitude is not null,
    'reports', case when r.kind = 'observed' and r.level in ('high', 'severe') and r.latitude is not null then coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('reportId', x.id, 'km', x.km) order by x.km, x.id)
      from (
        select s.id, round(public.agent_haversine_km(s.latitude, s.longitude, r.latitude, r.longitude)::numeric, 1) as km
        from public.sanket_reports s
        where s.origin_kind = 'user_submission' and s.status not in ('resolved', 'closed')
          and s.simulation_run_id is not distinct from r.simulation_run_id
          and s.latitude is not null and s.longitude is not null
          and public.agent_haversine_km(s.latitude, s.longitude, r.latitude, r.longitude) <= 5
        order by 2, s.id
        limit 200
      ) x), '[]'::jsonb) else '[]'::jsonb end);
end;
$$;
alter function public.agent_reports_near_risk(uuid) owner to postgres;
revoke all on function public.agent_reports_near_risk(uuid) from public, anon, authenticated;
grant execute on function public.agent_reports_near_risk(uuid) to service_role;

commit;

-- TATPAR context-aware triage (medha-rules-v3).
--
-- Adds to the transparent rule score, as named and explained factors:
-- * NIRIKSHA's evidence: contradictions and disagreements among the incident's reports, and
--   contradicting reports waiting for review, lower confidence (15 per contradiction, max 2;
--   5 per disagreement, max 2; 10 while a contradicting report waits) and ask a person to check.
--   They never lower the reported risk.
-- * People at risk across linked reports: the highest count any report gives (never a sum),
--   used when this report gives none; every report's value is shown and disagreement flagged.
-- * Access and infrastructure stated in the report text (fixed phrase lists, each quoted):
--   access cut off (+2), structural damage or landslide (+3), electrical hazard (+2),
--   dangerous water level (+2).
-- * reviewRequired with reasons (contradictions, a contradicting report waiting, confidence
--   below 50%, a disputed report), stored with the assessment.
-- Versioning: the previous rules stay callable as medha_calculate_priority_v2, and
-- ops_tatpar_rules_comparison shows v2 against v3 for open reports (staff, read-only).
-- Stored assessments change only when a reassessment is approved and run.
--
-- Forward-only. No record changes.
begin;

-- The previous rules (medha-rules-v2), kept for comparison.
create or replace function public.medha_calculate_priority_v2(p_report_id text)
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
begin
  select * into report_row
  from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission';
  if not found then
    raise exception 'Operational SANKET report % not found', p_report_id;
  end if;

  urgency_score := case report_row.urgency
    when 'critical' then 8
    when 'high' then 5
    when 'medium' then 3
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
      'points', 5,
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

  select coalesce(sum((factor ->> 'points')::integer), 0)
  into score
  from pg_catalog.jsonb_array_elements(factors) as entries(factor);

  priority := case
    when score >= 15 then 'critical'
    when score >= 10 then 'high'
    when score >= 6 then 'medium'
    else 'low'
  end;
  confidence := least(100, greatest(
    20,
    100
      - pg_catalog.jsonb_array_length(unknown_factors)::integer * 8
      - case when report_row.verification_status = 'verified' then 0 else 15 end
      - case when report_row.latitude is not null and report_row.longitude is not null then 0 else 10 end
  ) + field_confidence);

  return pg_catalog.jsonb_build_object(
    'priority', priority,
    'score', score,
    'confidence', confidence / 100.0,
    'factors', factors,
    'unknownFactors', unknown_factors,
    'assessedAt', assessed_at,
    'algorithmVersion', 'medha-rules-v2'
  );
end;
$$;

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
  review_reasons jsonb := '[]'::jsonb;
begin
  select * into report_row
  from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission';
  if not found then
    raise exception 'Operational SANKET report % not found', p_report_id;
  end if;

  urgency_score := case report_row.urgency
    when 'critical' then 8
    when 'high' then 5
    when 'medium' then 3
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
      'points', 5,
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
  phrase := (pg_catalog.regexp_match(report_text, '(road (is )?(blocked|cut off|washed away|under water|submerged)|no road access|cannot reach|can''t reach|bridge (has )?(collapsed|washed away|submerged|under water)|cut off from)'))[1];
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

  select coalesce(sum((factor ->> 'points')::integer), 0)
  into score
  from pg_catalog.jsonb_array_elements(factors) as entries(factor);

  priority := case
    when score >= 15 then 'critical'
    when score >= 10 then 'high'
    when score >= 6 then 'medium'
    else 'low'
  end;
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
    'algorithmVersion', 'medha-rules-v3',
    'reviewRequired', jsonb_array_length(review_reasons) > 0,
    'reviewReasons', review_reasons
  );
end;
$$;

create or replace function public.medha_assess_core(p_report_id text)
returns jsonb
language plpgsql
volatile
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  assessment jsonb;
begin
  perform 1 from public.sanket_reports
  where id = p_report_id and origin_kind = 'user_submission'
  for update;
  if not found then raise exception 'Operational SANKET report % not found', p_report_id; end if;
  assessment := public.medha_calculate_priority(p_report_id);

  insert into public.medha_incident_analysis (
    report_id, algorithm_version, suggested_priority, score, confidence, factors, assessed_at
  ) values (
    p_report_id,
    assessment ->> 'algorithmVersion',
    assessment ->> 'priority',
    (assessment ->> 'score')::integer,
    (assessment ->> 'confidence')::numeric,
    pg_catalog.jsonb_build_object(
      'factors', assessment -> 'factors',
      'unknownFactors', assessment -> 'unknownFactors',
      'reviewRequired', coalesce(assessment -> 'reviewRequired', 'false'::jsonb),
      'reviewReasons', coalesce(assessment -> 'reviewReasons', '[]'::jsonb)
    ),
    (assessment ->> 'assessedAt')::timestamptz
  )
  on conflict (report_id) do update set
    algorithm_version = excluded.algorithm_version,
    suggested_priority = excluded.suggested_priority,
    score = excluded.score,
    confidence = excluded.confidence,
    factors = excluded.factors,
    assessed_at = excluded.assessed_at;
  return assessment;
end;
$$;

create function public.ops_tatpar_rules_comparison(p_dataset_mode text default 'live_demo', p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  perform public.ops_assert_dataset_mode(p_dataset_mode);
  return coalesce((
    select pg_catalog.jsonb_agg(row_json order by (row_json ->> 'changed')::boolean desc, row_json ->> 'reportId')
    from (
      select pg_catalog.jsonb_build_object(
        'reportId', r.id,
        'v2', pg_catalog.jsonb_build_object('priority', v2.a ->> 'priority', 'score', (v2.a ->> 'score')::integer, 'confidence', (v2.a ->> 'confidence')::numeric),
        'v3', pg_catalog.jsonb_build_object('priority', v3.a ->> 'priority', 'score', (v3.a ->> 'score')::integer, 'confidence', (v3.a ->> 'confidence')::numeric,
                'reviewRequired', v3.a -> 'reviewRequired'),
        'newFactors', (select coalesce(pg_catalog.jsonb_agg(f ->> 'label'), '[]'::jsonb) from pg_catalog.jsonb_array_elements(v3.a -> 'factors') f
                       where f ->> 'key' in ('niriksha-conflicts', 'linked-people-trapped', 'linked-injuries', 'linked-vulnerable',
                                            'access-cut-off', 'structural-damage', 'electrical-hazard', 'dangerous-water')),
        'changed', (v2.a ->> 'priority') is distinct from (v3.a ->> 'priority') or (v2.a ->> 'score') is distinct from (v3.a ->> 'score')
                   or (v2.a ->> 'confidence') is distinct from (v3.a ->> 'confidence')) as row_json
      from (select * from public.sanket_reports r
            where r.origin_kind = 'user_submission' and r.status not in ('resolved', 'closed')
              and public.ops_dataset_visible(p_dataset_mode, public.ops_dataset_of(r.simulation_run_id, r.id, r.summary), r.simulation_run_id, null)
            order by r.created_at desc limit greatest(1, least(coalesce(p_limit, 100), 500))) r
      cross join lateral (select public.medha_calculate_priority_v2(r.id) as a) v2
      cross join lateral (select public.medha_calculate_priority(r.id) as a) v3
    ) x), '[]'::jsonb);
end;
$$;

alter function public.medha_calculate_priority_v2(text) owner to postgres;
alter function public.ops_tatpar_rules_comparison(text, integer) owner to postgres;
revoke all on function public.medha_calculate_priority_v2(text) from public, anon, authenticated;
revoke all on function public.ops_tatpar_rules_comparison(text, integer) from public, anon;
grant execute on function public.ops_tatpar_rules_comparison(text, integer) to authenticated;

commit;

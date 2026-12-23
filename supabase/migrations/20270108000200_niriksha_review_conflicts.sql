-- NIRIKSHA: name a contradiction in a review as well as in a would-be link.
--
-- Found by the accuracy test (tests/niriksha-accuracy.test.mjs, pair 47): "all are safe" against six
-- people trapped, both without GPS, went to a person as an ordinary possible duplicate. It was never
-- linked, but the review did not say "conflicting details", so the Command Centre did not mark it as
-- a contradiction. Life-safety conflicts are now checked for review candidates too.
--
-- Functions only: niriksha_match_report is redefined, copied verbatim from
-- 20261229000100_niriksha_conflict_analysis.sql except for the band check and its comment.
-- A review stays a review; nothing is linked that was not linked before.
begin;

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
    -- A would-be link that contradicts the incident on a life-safety fact goes to review. A review is checked
    -- too, so a contradiction without coordinates is also named as one.
    select incident_id, matched_report_id, s,
           case when s ->> 'band' in ('link', 'review') then public.niriksha_hard_conflicts(rep.id, incident_id) else '[]'::jsonb end as hard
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

alter function public.niriksha_match_report(text) owner to postgres;
revoke all on function public.niriksha_match_report(text) from public, anon, authenticated;

commit;

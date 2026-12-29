-- The officer's match comparison also shows NIRIKSHA's per-dimension verdicts (place, time, people,
-- stage, needs, text: agrees / compatible / conflicts / unknown, each with its reason), so the person
-- deciding sees why a pair was joined, kept for review or only shown.
--
-- Same as 20270102000500 plus a 'dimensions' block. The verdicts are recomputed when the officer
-- opens the comparison, from the two reports (which never change) and the current, versioned
-- scorer; 'algorithm' names the version that produced them. Read-only: nothing is stored, no
-- decision changes, and access is unchanged (active helpers and admins; grants are kept by
-- create or replace).
begin;

create or replace function public.niriksha_candidate_comparison(p_candidate_id bigint) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  cand public.niriksha_match_candidates%rowtype;
  pair jsonb;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  select * into cand from public.niriksha_match_candidates where id = p_candidate_id;
  if not found then
    return null;
  end if;
  pair := public.niriksha_score_pair(cand.report_id, cand.matched_report_id);
  return public.niriksha_compare_reports(cand.report_id, cand.matched_report_id)
    || pg_catalog.jsonb_build_object('candidateId', cand.id, 'reportId', cand.report_id, 'matchedReportId', cand.matched_report_id,
         'incidentConflicts', public.niriksha_hard_conflicts(cand.report_id, cand.incident_id),
         'relationship', public.niriksha_relationship(cand.matched_report_id, cand.report_id),
         'dimensions', case when coalesce((pair -> 'dimensions' ->> 'available')::boolean, false) then
           pg_catalog.jsonb_build_object(
             'algorithm', pair ->> 'algorithm',
             'band', pair ->> 'band',
             'items', (select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'dimension', d.k, 'verdict', pair -> 'dimensions' -> d.k ->> 'verdict',
                 'reason', pair -> 'dimensions' -> d.k ->> 'reason') order by d.n)
               from unnest(array['place', 'time', 'people', 'stage', 'needs', 'text']) with ordinality as d(k, n)
               where pair -> 'dimensions' -> d.k is not null))
           end);
end;
$$;

commit;

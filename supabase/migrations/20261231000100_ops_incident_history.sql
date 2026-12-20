-- The Command Centre's incident history, assembled on the server for helpers and admins.
--
-- ops_incident_history(incident) returns, for every report that is or was part of the incident:
--   decision      every agent proposal: what it proposed and why, its status, who approved,
--                 rejected or cancelled it and why, and the failure when it failed
--   status        report status changes with who made them
--   claim         a responder taking the incident
--   field         responder field reports (status, note, rescued count)
--   dismissal     an administrator closing a report without a team
--   notification  each in-app notification to a citizen: what it said, when it was recorded
--                 and whether the citizen has read it (it is shown in the app, never emailed or texted)
--   picture       each recorded change of NIRIKSHA's incident picture
-- plus the latest incident picture itself. Reporter contact details are never included.
--
-- Read-only. Forward-only. No record changes.
begin;

create function public.ops_incident_history(p_incident text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $$
declare
  reports text[];
  orders text[];
  items jsonb;
begin
  if auth.uid() is null or not (public.has_active_role('helper') or public.has_active_role('admin')) then
    raise exception 'Approved, active helper access is required' using errcode = '42501';
  end if;
  select coalesce(pg_catalog.array_agg(distinct report_id), '{}') into reports
  from public.niriksha_incident_reports where incident_id = p_incident;
  if cardinality(reports) = 0 then
    return null;
  end if;
  select coalesce(pg_catalog.array_agg(id), '{}') into orders from public.sena_dispatch_orders where incident_id = any(reports);

  select coalesce(pg_catalog.jsonb_agg(x order by x ->> 'at' desc), '[]'::jsonb) into items from (
    -- Agent proposals and the people who decided them.
    select pg_catalog.jsonb_build_object(
      'at', coalesce(a.decided_at, a.created_at), 'kind', 'decision', 'ref', a.target_id,
      'actor', a.agent, 'title', a.action_type,
      'detail', a.rationale,
      'outcome', a.status,
      'approval', case
        when a.status in ('awaiting_approval', 'escalated') then 'waiting for a person'
        when a.decided_by is not null then a.status || ' by ' || coalesce(p.display_name, 'a person')
        when a.status = 'executed' then 'executed automatically within policy'
        when a.status = 'shadowed' then 'recorded only (shadow mode)'
        else a.status end,
      'reason', a.decision_reason,
      'failure', case when a.status = 'failed' then coalesce(a.error ->> 'message', a.error ->> 'code', a.error::text) end,
      'proposedAt', a.created_at) as x
    from public.agent_actions a
    left join public.user_profiles p on p.id = a.decided_by
    where a.target_id = any(reports) or a.target_id = p_incident or a.target_id = any(orders)

    union all
    select pg_catalog.jsonb_build_object('at', h.created_at, 'kind', 'status', 'ref', h.report_id,
      'actor', h.actor_label_snapshot,
      'title', h.report_id || ': ' || coalesce(h.from_status::text, 'new') || ' → ' || h.to_status::text, 'detail', h.note)
    from public.sanket_report_status_history h where h.report_id = any(reports)

    union all
    select pg_catalog.jsonb_build_object('at', s.assigned_at, 'kind', 'claim', 'ref', s.report_id,
      'actor', s.helper_name_snapshot, 'title', s.report_id || ' assigned to ' || coalesce(s.helper_name_snapshot, 'a responder'),
      'detail', s.note, 'outcome', case when s.ended_at is null then 'current' else 'ended' end)
    from public.sanket_report_assignments s where s.report_id = any(reports)

    union all
    select pg_catalog.jsonb_build_object('at', f.created_at, 'kind', 'field', 'ref', f.order_id,
      'actor', f.actor_label,
      'title', case when f.status is null or f.status = 'supplies' then 'Supplies updated' else 'Field: ' || replace(f.status, '_', ' ') end
        || case when f.rescued_count is not null then ' (' || f.rescued_count || ' rescued)' else '' end,
      'detail', f.note)
    from public.ops_field_reports f where f.incident_id = any(reports)

    union all
    select pg_catalog.jsonb_build_object('at', d.dismissed_at, 'kind', 'dismissal', 'ref', d.report_id,
      'actor', d.dismissed_by_label, 'title', d.report_id || ' dismissed (' || replace(d.category, '_', ' ') || ')', 'detail', d.reason,
      'outcome', case when d.incident_closed then 'incident closed' end)
    from public.sanket_report_dismissals d where d.report_id = any(reports)

    union all
    select pg_catalog.jsonb_build_object('at', n.created_at, 'kind', 'notification', 'ref', n.report_id,
      'actor', case when n.kind = 'team_message' then 'SANDESH (approved)' else 'ABHEDYA' end,
      'title', 'Citizen notified: ' || n.title, 'detail', n.body,
      'outcome', case when n.read_at is null then 'shown in the app · not read yet' else 'shown in the app · read' end,
      'readAt', n.read_at)
    from public.citizen_notifications n where n.report_id = any(reports)

    union all
    select pg_catalog.jsonb_build_object('at', pc.computed_at, 'kind', 'picture', 'ref', pc.incident_id,
      'actor', 'NIRIKSHA', 'title', 'Incident picture updated (' || replace(pc.cause, '_', ' ') || ')',
      'detail', pc.picture ->> 'summary',
      'outcome', case when (pc.picture ->> 'reviewRequired')::boolean then 'needs review' else 'no review needed' end)
    from public.niriksha_incident_pictures pc where pc.incident_id = p_incident
  ) t;

  return pg_catalog.jsonb_build_object(
    'incidentId', p_incident,
    'items', items,
    'picture', (select pc.picture || pg_catalog.jsonb_build_object('computedAt', pc.computed_at, 'cause', pc.cause,
                  'versions', (select count(*) from public.niriksha_incident_pictures v where v.incident_id = p_incident))
                from public.niriksha_incident_pictures pc where pc.incident_id = p_incident order by pc.id desc limit 1));
end;
$$;

alter function public.ops_incident_history(text) owner to postgres;
revoke all on function public.ops_incident_history(text) from public, anon;
grant execute on function public.ops_incident_history(text) to authenticated;

commit;

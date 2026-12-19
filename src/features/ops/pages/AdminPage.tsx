import { useCallback, useEffect, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { useOps } from '../OpsContext'
import { admin, type HelperApplication, type ProfileRow } from '../data'
import { Age, Filter, Notice, Panel, ReasonAction } from '../ui'

export default function AdminPage() {
  const { role, snapshot, run } = useOps()
  const [applications, setApplications] = useState<HelperApplication[] | null>(null)
  const [profiles, setProfiles] = useState<ProfileRow[] | null>(null)
  const [error, setError] = useState<{ applications?: string; profiles?: string }>({})
  const [roleFilter, setRoleFilter] = useState('all')

  const load = useCallback(async () => {
    const [apps, users] = await Promise.allSettled([admin.listApplications(), admin.listProfiles()])
    setApplications(apps.status === 'fulfilled' ? apps.value : [])
    setProfiles(users.status === 'fulfilled' ? users.value : [])
    setError({
      applications: apps.status === 'rejected' ? String(apps.reason?.message ?? apps.reason) : undefined,
      profiles: users.status === 'rejected' ? String(users.reason?.message ?? users.reason) : undefined,
    })
  }, [])

  useEffect(() => {
    // Loading admin data is an async effect; the state updates happen after the awaits.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (role === 'admin') void load()
  }, [role, load])

  if (role !== 'admin') return <Navigate to="/ops" replace />

  const pending = (applications ?? []).filter((a) => a.status === 'pending')
  const reviewed = (applications ?? []).filter((a) => a.status !== 'pending')
  const shownProfiles = (profiles ?? []).filter((p) => roleFilter === 'all' || p.role === roleFilter)
  const humanDecisions = (snapshot.actions ?? []).filter((a) => a.decided_at && a.executed_by_kind !== 'agent' && a.decision_reason)
  const names = new Map((profiles ?? []).map((p) => [p.id, p.display_name ?? p.id.slice(0, 8)]))

  const review = (application: HelperApplication, decision: 'approved' | 'rejected', note: string) =>
    run('admin', async () => {
      await admin.reviewApplication(application.id, decision, note)
      await load()
    })

  return (
    <div className="ops-page">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Administration</p>
          <h1>Access and audit</h1>
          <p>Helper access requests, the accounts on the platform, and the human decisions recorded against agent actions.</p>
        </div>
      </header>

      <Panel title="Access requests" subtitle="Approving a request gives the account the helper role" loading={applications === null} error={error.applications ?? null} empty={pending.length === 0} emptyText="No access requests are waiting.">
        <div className="ops-stack">
          {pending.map((a) => (
            <article key={a.id} className="ops-card">
              <header className="ops-row"><strong>{a.displayName ?? 'Unnamed applicant'}</strong> <span className="ops-muted">{a.organization} · <Age at={a.createdAt} /></span></header>
              <p>{a.applicationDetails}</p>
              {a.phone && <p className="ops-muted">Phone on file: {a.phone}</p>}
              <div className="ops-card-actions">
                <ReasonAction label="Approve as helper" placeholder="Approval note (recorded)" onSubmit={(note) => review(a, 'approved', note)} />
                <ReasonAction label="Reject" tone="danger" placeholder="Reason for rejection (recorded)" onSubmit={(note) => review(a, 'rejected', note)} />
              </div>
            </article>
          ))}
        </div>
      </Panel>

      <div className="ops-grid ops-grid-2">
        <Panel title="Accounts and roles" subtitle="Read-only: roles change only through the access-request workflow" loading={profiles === null} error={error.profiles ?? null}
          actions={<Filter label="Role" value={roleFilter} onChange={setRoleFilter} options={[['all', 'All'], ['victim', 'Citizens'], ['helper', 'Helpers'], ['admin', 'Administrators']]} />}
          empty={shownProfiles.length === 0} emptyText="No accounts match this filter.">
          <table className="ops-table">
            <thead><tr><th>Name</th><th>Role</th><th>Status</th><th>Joined</th></tr></thead>
            <tbody>{shownProfiles.map((p) => <tr key={p.id}><td>{p.display_name ?? <span className="ops-muted">profile incomplete</span>}</td><td>{p.role}</td><td>{p.account_status}</td><td><Age at={p.created_at} /></td></tr>)}</tbody>
          </table>
        </Panel>

        <Panel title="Administrative audit history" subtitle="Reviewed access requests and human decisions on agent actions">
          <Notice>The platform audit log (policy, cap and agent changes) is not readable from the browser. These are the decisions that are.</Notice>
          <h3 className="ops-h3">Access requests reviewed</h3>
          {reviewed.length === 0 ? <p className="ops-muted">None yet.</p> : (
            <ul className="ops-list ops-list-compact">
              {reviewed.map((a) => <li key={a.id}><strong>{a.displayName ?? 'Applicant'}</strong> — {a.status}{a.reviewNote && `: ${a.reviewNote}`} <span className="ops-muted">(requested <Age at={a.createdAt} />)</span></li>)}
            </ul>
          )}
          <h3 className="ops-h3">Decisions on agent actions</h3>
          {humanDecisions.length === 0 ? <p className="ops-muted">None yet.</p> : (
            <ul className="ops-list ops-list-compact">
              {humanDecisions.slice(0, 40).map((a) => (
                <li key={a.id}><code>{a.action_type}</code> → <code>{a.target_id}</code>: <strong>{a.status}</strong> by {a.decided_by ? names.get(a.decided_by) ?? 'a person' : 'a person'} — {a.decision_reason} <Age at={a.decided_at} /></li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  )
}

import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Clock, MapPin, Users as People } from 'lucide-react'
import { useOps } from '../OpsContext'
import OpsMap from '../OpsMap'
import { ops } from '../data'
import {
  ageLabel, dismissalLabel, messageDelivery, PRIORITY_RANK, type IncidentMember, type IncidentView, type OrderRow, type Priority,
} from '../model'
import { CandidateComparison, ConflictPanel, IncidentTimeline, WorkflowStrip } from './IncidentAnalysis'
import { useIncidentHistory } from './useIncidentHistory'
import { DecisionTrace } from './DecisionTrace'
import { ActionStatusTag, Age, DecisionCard, DismissReportAction, Empty, IncidentLink, Notice, Panel, PriorityTag, ReasonAction, SimTag, StatusTag, useIdempotencyKeys } from '../ui'

const PRIORITIES: Priority[] = ['critical', 'high', 'medium', 'low']

function reasonsText(reasons: unknown): string {
  return Array.isArray(reasons) ? reasons.map(String).join(' · ') : ''
}

export default function IncidentWorkspace() {
  const { id = '' } = useParams()
  const { incidents, loadedAt, errors, snapshot } = useOps()
  const incident = incidents.find((i) => i.id === id)
  // Decisions with who made them, status changes, claims, field reports, notifications and NIRIKSHA's picture.
  const history = useIncidentHistory(id)

  if (loadedAt === null) return <div className="ops-page"><Panel title={`Incident ${id}`} loading /></div>
  if (!incident) {
    return (
      <div className="ops-page">
        <BackLink />
        <Panel title={`Incident ${id}`} error={errors.incidents ? `Incidents could not be loaded: ${errors.incidents}` : null} empty emptyText="This incident was not found, or you do not have access to it." />
      </div>
    )
  }
  const mergedInto = incident.row.merged_into
  return (
    <div className="ops-page">
      <BackLink />
      <IncidentHero incident={incident} />
      <WorkflowStrip incident={incident} history={history.history} />
      {incident.simulated && <Notice tone="warn">Simulated incident. It is not a real emergency and is kept separate from real records.</Notice>}
      {mergedInto && <Notice tone="warn">This incident was merged into <IncidentLink id={mergedInto} />. Its history is kept here.</Notice>}
      {incident.row.primary_review_reason && <Notice tone="warn">Primary report needs review: {incident.row.primary_review_reason}</Notice>}

      {incident.pendingDecisions.length > 0 && (
        <Panel title="Decisions waiting for a person" subtitle="Agent proposals for this incident. None of them has been executed.">
          <div className="ops-stack">{incident.pendingDecisions.map((a) => <DecisionCard key={a.id} action={a} />)}</div>
        </Panel>
      )}

      <DecisionTrace incident={incident} history={history.history} />

      <div className="ops-grid ops-grid-2">
        <ReportsPanel incident={incident} />
        <Panel title="Location">
          <OpsMap incidents={[incident]} units={(snapshot.units ?? []).filter((u) => incident.activeOrder?.unit_id === u.id)} height={300} selectedId={incident.id} />
        </Panel>
      </div>

      <ConflictPanel incidentId={incident.id} picture={history.history?.picture ?? null} loading={history.loading} error={history.error} />

      <div className="ops-grid ops-grid-2">
        <NirikshaPanel incident={incident} />
        <TatparPanel incident={incident} />
      </div>
      <div className="ops-grid ops-grid-2">
        <RakshaPanel incident={incident} />
        <SandeshPanel incident={incident} />
      </div>
      <IncidentTimeline incident={incident} history={history.history} error={history.error} />
    </div>
  )
}

function BackLink() {
  const { mode } = useOps()
  return <Link className="ops-back" to={`/ops${mode === 'live_demo' ? '' : `?mode=${mode}`}`}><ArrowLeft size={14} aria-hidden="true" /> Command Centre</Link>
}

// ---------------------------------------------------------------------------

function ReportsPanel({ incident }: { incident: IncidentView }) {
  return (
    <Panel title="Reports and evidence" subtitle="Citizen reports in this incident. The primary report carries verification and dispatch." empty={incident.members.length === 0} emptyText="No active reports.">
      <div className="ops-stack">
        {incident.members.map((m) => <ReportCard key={m.membership.id} member={m} incident={incident} />)}
      </div>
    </Panel>
  )
}

const DISMISSABLE = ['submitted', 'incoming', 'under_review']

function ReportCard({ member, incident }: { member: IncidentMember; incident: IncidentView }) {
  const { run, snapshot } = useOps()
  const { membership, report } = member
  const isPrimary = membership.id === incident.row.primary_membership_id
  const dismissal = (snapshot.dismissals ?? []).find((d) => d.report_id === membership.report_id) ?? null
  // The server enforces the same rules; this only hides a button that would be refused.
  const canDismiss = !!report && DISMISSABLE.includes(report.status) && !incident.activeOrder && !dismissal
    && (!isPrimary || incident.members.length === 1)
  const impacts = report?.reportedImpacts
  return (
    <article className={`ops-card ${isPrimary ? 'ops-card-primary' : ''}`}>
      <header className="ops-row">
        <code>{membership.report_id}</code>
        <span className={`ops-tag ${isPrimary ? 'ops-tag-primary' : ''}`}>{isPrimary ? 'PRIMARY' : 'LINKED'}</span>
        {report && <StatusTag status={report.verificationStatus} />}
        {report && <StatusTag status={report.status} />}
        <span className="ops-muted">{membership.cause.replace(/_/g, ' ')} by {membership.linked_by_label}{membership.score !== null ? ` · match ${Number(membership.score).toFixed(2)}` : ''}</span>
      </header>
      {!report && <p className="ops-muted">Report details are not available to you.</p>}
      {report && (
        <>
          <p><strong>{report.category.replace(/_/g, ' ')}</strong> · reported urgency {report.urgency} · <Age at={report.createdAt} /></p>
          <p>{report.summary}</p>
          {report.details && <p className="ops-muted">{report.details}</p>}
          <p className="ops-muted">
            Needs: {report.assistanceNeeds?.length ? report.assistanceNeeds.join(', ') : 'none stated'}
            {impacts && ` · affected ${impacts.peopleAffected ?? '?'} · trapped ${impacts.peopleTrapped ?? '?'} · injured ${impacts.reportedInjuries ?? '?'} · vulnerable ${impacts.vulnerablePeople ?? '?'}`}
          </p>
          <p className="ops-muted">
            Source: {report.provenance?.sourceLabel ?? report.provenance?.sourceMode ?? 'unknown'}
            {report.location.latitude !== null ? ` · ${report.location.latitude?.toFixed(4)}, ${report.location.longitude?.toFixed(4)}` : ' · no coordinates'}
          </p>
          {membership.reasons !== null && reasonsText(membership.reasons) && <p className="ops-muted">Match evidence: {reasonsText(membership.reasons)}</p>}
        </>
      )}
      {dismissal && (
        <p className="ops-muted">
          Dismissed without a dispatch ({dismissalLabel(dismissal.category)}) by {dismissal.dismissed_by_label} <Age at={dismissal.dismissed_at} />: {dismissal.reason}
        </p>
      )}
      <div className="ops-card-actions">
        {isPrimary && report?.verificationStatus === 'unverified' && (
          <>
            <ReasonAction label="Verify report" placeholder="How was this verified? (recorded)" onSubmit={(note) => run('verify', () => ops.review(membership.report_id, 'verified', note))} />
            <ReasonAction label="Request information" tone="neutral" placeholder="What is missing? (recorded)" onSubmit={(note) => run('review', () => ops.review(membership.report_id, 'request_information', note))} />
          </>
        )}
        {!isPrimary && (
          <>
            <ReasonAction label="Make primary" tone="neutral" placeholder="Why should this report become primary? (recorded)" onSubmit={(reason) => run('replace', () => ops.replacePrimary(incident.id, membership.report_id, reason))} />
            <ReasonAction label="Unlink" tone="danger" placeholder="Why is this a different incident? (recorded)" onSubmit={(reason) => run('unlink', () => ops.unlinkReport(membership.report_id, reason))} />
          </>
        )}
        {canDismiss && <DismissReportAction reportId={membership.report_id} />}
      </div>
    </article>
  )
}

// ---------------------------------------------------------------------------

function NirikshaPanel({ incident }: { incident: IncidentView }) {
  const { run } = useOps()
  const pending = incident.candidates.filter((c) => c.decision === 'pending')
  const decided = incident.candidates.filter((c) => c.decision !== 'pending')
  return (
    <Panel agent="NIRIKSHA" title="NIRIKSHA intelligence" subtitle="Possible duplicates that NIRIKSHA would not link on its own, and the membership history">
      <h3 className="ops-h3">Match reviews</h3>
      {pending.length === 0 && <Empty>No match reviews are waiting.</Empty>}
      <div className="ops-stack">
        {pending.map((c) => (
          <article key={c.id} className="ops-card">
            <header className="ops-row">
              <code>{c.report_id}</code> <span className="ops-muted">may belong to</span> <IncidentLink id={c.incident_id} />
              <span className="ops-tag">{c.band.replace('_', ' ')}</span>
              {c.score !== null && <span className="ops-muted">score {Number(c.score).toFixed(2)}</span>}
            </header>
            <p className="ops-muted">{reasonsText(c.reasons)}</p>
            <div className="ops-card-actions">
              <CandidateComparison candidateId={c.id} />
              <ReasonAction label="Same incident: merge" placeholder="Why are these the same incident? (recorded)" onSubmit={(note) => run('confirm', () => ops.confirmMatch(c.id, note))} />
              <ReasonAction label="Different incidents" tone="neutral" placeholder="Why are these different? (recorded)" onSubmit={(note) => run('reject', () => ops.rejectMatch(c.id, note))} />
            </div>
          </article>
        ))}
      </div>
      {decided.length > 0 && (
        <>
          <h3 className="ops-h3">Decided</h3>
          <ul className="ops-list ops-list-compact">
            {decided.map((c) => <li key={c.id}><code>{c.report_id}</code> → {c.incident_id}: <strong>{c.decision}</strong> {c.review_note && `— ${c.review_note}`} <Age at={c.reviewed_at} /></li>)}
          </ul>
        </>
      )}
      <h3 className="ops-h3">Membership history</h3>
      <ul className="ops-list ops-list-compact">
        {incident.history.map((m) => (
          <li key={m.id}>
            <code>{m.report_id}</code> {m.role} · {m.cause.replace(/_/g, ' ')} by {m.linked_by_label} <Age at={m.linked_at} />
            {m.ended_at && <span className="ops-muted"> · ended ({m.end_reason}) <Age at={m.ended_at} /></span>}
          </li>
        ))}
      </ul>
    </Panel>
  )
}

// ---------------------------------------------------------------------------

function TatparPanel({ incident }: { incident: IncidentView }) {
  const { run, snapshot, busy } = useOps()
  const [priority, setPriority] = useState<Priority>(incident.priority ?? 'high')
  const reportIds = new Set(incident.members.map((m) => m.membership.report_id))
  const history = (snapshot.events ?? []).filter((e) => e.event_type === 'incident.assessed' && reportIds.has(e.aggregate_id))
  return (
    <Panel agent="TATPAR" title="TATPAR assessment" subtitle={<>Incident priority is computed from its reports (or a manual incident priority). Currently <PriorityTag priority={incident.priority} /></>}>
      <div className="ops-stack">
        {incident.members.map((m) => {
          const stored = m.analysis
          const live = m.report?.analysis
          return (
            <article key={m.membership.id} className="ops-card">
              <header className="ops-row">
                <code>{m.membership.report_id}</code>
                {stored ? <PriorityTag priority={stored.suggested_priority} /> : <span className="ops-tag" title="No recorded assessment event is visible for this report">no recorded assessment</span>}
                {!stored && live && <span className="ops-muted">calculated now: {live.priority} · score {live.score} · confidence {Number(live.confidence).toFixed(2)}</span>}
                {stored && <span className="ops-muted">score {stored.score} · confidence {Number(stored.confidence).toFixed(2)} · {stored.algorithm_version} · <Age at={stored.assessed_at} /></span>}
                {m.report?.priorityOverride && <span className="ops-tag ops-phase-needs_decision">override: {m.report.priorityOverride.priority}</span>}
              </header>
              {m.report?.priorityOverride && <p className="ops-muted">Override by {m.report.priorityOverride.by}: {m.report.priorityOverride.reason}</p>}
              {live?.reviewRequired && <Notice tone="warn"><strong>TATPAR asks a person to check this assessment:</strong> {(live.reviewReasons ?? []).join(' · ')}</Notice>}
              {live && (
                <details>
                  <summary>Assessment factors ({live.factors.length}){live.unknownFactors?.length ? `, ${live.unknownFactors.length} unknown` : ''}</summary>
                  <ul className="ops-factors">
                    {live.factors.map((f, i) => <li key={f.key ?? `${f.label}-${i}`}><span className="ops-points">{f.points >= 0 ? '+' : ''}{f.points}</span> <strong>{f.label}</strong><br /><span className="ops-muted">{f.explanation}</span></li>)}
                    {(live.unknownFactors ?? []).map((f, i) => <li key={f.key ?? `${f.label}-${i}`} className="ops-muted">? {f.label}</li>)}
                  </ul>
                  <p className="ops-muted">Factors as calculated now; the recorded assessment above is what the agents used.</p>
                </details>
              )}
              <div className="ops-card-actions">
                <button type="button" className="ops-btn ops-btn-neutral" disabled={busy !== null || !m.report} onClick={() => void run('reassess', () => ops.reassess(m.membership.report_id))}>Re-assess</button>
              </div>
            </article>
          )
        })}
      </div>
      <h3 className="ops-h3">Set incident priority</h3>
      <ReasonAction label="Set incident priority" placeholder="Why override the computed priority? (recorded)" onSubmit={(reason) => run('priority', () => ops.setIncidentPriority(incident.id, priority, reason))}>
        <label className="ops-filter"><span>Priority</span>
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select>
        </label>
      </ReasonAction>
      <h3 className="ops-h3">Assessment history</h3>
      {history.length === 0 ? <Empty>No assessment events recorded.</Empty> : (
        <ul className="ops-list ops-list-compact">
          {history.map((e) => (
            <li key={e.id}><code>{e.aggregate_id}</code> {String(e.payload?.priority ?? '')} {e.payload?.score !== undefined && `(score ${String(e.payload.score)})`} <Age at={e.created_at} /></li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

// ---------------------------------------------------------------------------

function OrderCard({ order, incidentPriority }: { order: OrderRow; incidentPriority: Priority | null }) {
  const below = incidentPriority && (PRIORITY_RANK[incidentPriority] ?? 0) > (PRIORITY_RANK[order.priority] ?? 0)
  return (
    <article className="ops-card">
      <header className="ops-row">
        <code>{order.id}</code> <strong>{order.unit_name}</strong> <StatusTag status={order.status} /> <PriorityTag priority={order.priority} />
        <span className="ops-muted">for {order.incident_id} by {order.assigned_by} · <Age at={order.dispatched_at} /></span>
      </header>
      {below && <Notice tone="warn">The incident is now {incidentPriority}; this order was planned at {order.priority}. RAKSHA raises this for a person to review; the order is never changed automatically.</Notice>}
      <p>{order.mission_brief}</p>
      {order.reassignment_reason && <p className="ops-muted">Reassigned: {order.reassignment_reason}</p>}
      {order.cancelled_at && <Notice tone="warn">Cancelled by {order.cancelled_by_label} <Age at={order.cancelled_at} />: {order.cancellation_reason}. The unit was released and the report returned to review.</Notice>}
      {order.field_logs?.length > 0 && (
        <details>
          <summary>Field log ({order.field_logs.length})</summary>
          <ul className="ops-list ops-list-compact">{order.field_logs.map((l) => <li key={l.id}>{l.stage && <strong>{l.stage.replace(/_/g, ' ')}: </strong>}{l.text} <span className="ops-muted">— {l.by} <Age at={l.at} /></span></li>)}</ul>
        </details>
      )}
    </article>
  )
}

function RakshaPanel({ incident }: { incident: IncidentView }) {
  const { run, snapshot, role, mode } = useOps()
  const keyFor = useIdempotencyKeys()
  const units = (snapshot.units ?? []).filter((u) => u.status === 'available' && (u.simulation_run_id ?? null) === (incident.row.simulation_run_id ?? null))
  const primary = incident.primary
  const [unitId, setUnitId] = useState('')
  const [priority, setPriority] = useState<Priority>(incident.priority ?? 'high')
  const canDispatch = !incident.activeOrder && incident.open && primary?.report?.verificationStatus === 'verified'
  const blocker = incident.activeOrder ? null
    : !incident.open ? 'The incident is not open.'
    : primary?.report?.verificationStatus !== 'verified' ? 'The primary report must be verified before a unit can be dispatched.'
    : units.length === 0 ? 'No matching unit is available.' : null
  return (
    <Panel agent="RAKSHA" title="RAKSHA assignments" subtitle="One response per incident, dispatched against the primary report">
      {incident.orders.length === 0 && <Empty>No unit has been assigned.</Empty>}
      <div className="ops-stack">{incident.orders.map((o) => <OrderCard key={o.id} order={o} incidentPriority={incident.priority} />)}</div>
      {canDispatch && units.length > 0 && primary && (
        <>
          <h3 className="ops-h3">Dispatch a unit</h3>
          <ReasonAction label="Dispatch" placeholder="Mission brief for the unit" confirmLabel="Commit dispatch: this cannot be undone"
            warning={<>A dispatch cannot be undone. The unit is committed now; later changes are a reassignment or a resolution, both recorded.</>}
            onSubmit={(brief) => {
            if (!unitId) return Promise.resolve('Choose a unit first.')
            return run('dispatch', () => ops.dispatch(primary.membership.report_id, unitId, priority, brief,
              { idempotencyKey: keyFor(`${primary.membership.report_id}:${unitId}:${priority}:${brief.trim()}`), datasetMode: mode }))
          }}>
            <div className="ops-row">
              <label className="ops-filter"><span>Unit</span>
                <select value={unitId} onChange={(e) => setUnitId(e.target.value)} required>
                  <option value="">Choose…</option>
                  {units.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.agency} · {(u.capabilities ?? []).join(', ')}</option>)}
                </select>
              </label>
              <label className="ops-filter"><span>Priority</span>
                <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select>
              </label>
            </div>
          </ReasonAction>
        </>
      )}
      {incident.activeOrder && primary && (
        <>
          <h3 className="ops-h3">Reassign</h3>
          {units.length === 0 ? <Empty>No available unit to reassign to.</Empty> : (
            <ReasonAction label="Reassign unit" tone="neutral" placeholder="Why is the unit being replaced? (recorded)" onSubmit={(reason) => {
              if (!unitId) return Promise.resolve('Choose a unit first.')
              return run('reassign', () => ops.reassign(incident.activeOrder!.incident_id, incident.activeOrder!.id, unitId, reason))
            }}>
              <label className="ops-filter"><span>New unit</span>
                <select value={unitId} onChange={(e) => setUnitId(e.target.value)} required>
                  <option value="">Choose…</option>
                  {units.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.agency}</option>)}
                </select>
              </label>
            </ReasonAction>
          )}
          <h3 className="ops-h3">Cancel dispatch</h3>
          <ReasonAction label="Cancel dispatch" tone="danger" placeholder="Why is this dispatch being stood down? (recorded; at least 10 characters)" confirmLabel="Cancel this dispatch"
            warning={<>The team is stood down and {incident.activeOrder.unit_name} becomes available. The report goes back to review so it can be dispatched again. The citizen is told the team was stood down, not your reason.</>}
            onSubmit={(reason) => run('cancel', () => ops.cancelDispatch(incident.activeOrder!.incident_id, incident.activeOrder!.id, reason,
              { idempotencyKey: keyFor(`cancel:${incident.activeOrder!.id}:${reason.trim()}`), datasetMode: mode }))} />
          {role === 'helper' && <p className="ops-muted">Stage updates and field logs: <Link className="ops-link" to="/helper/sena">RAKSHA field console</Link>.</p>}
        </>
      )}
      {blocker && !incident.activeOrder && <p className="ops-muted">{blocker}</p>}
      {!incident.activeOrder && (() => {
        const noUnit = incident.actions.filter((a) => a.action_type === 'raksha.no_suitable_unit').sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
        if (!noUnit) return null
        const args = (noUnit.args ?? {}) as { requiredCapabilities?: string[]; considered?: Array<{ id: string; name: string; distanceKm: number | null; reasons: string[] }>; nextSteps?: string[] }
        return (
          <section className="ops-stack">
            <Notice tone="warn"><strong>No suitable unit is free.</strong> RAKSHA found no available unit with {(args.requiredCapabilities ?? []).join(', ') || 'the needed capabilities'}. Nothing was dispatched; the citizen was told no team is assigned yet.</Notice>
            {(args.nextSteps ?? []).length > 0 && (
              <>
                <h3 className="ops-h3">Next steps</h3>
                <ol className="ops-list ops-list-compact">{args.nextSteps!.map((s) => <li key={s}>{s}</li>)}</ol>
              </>
            )}
            {(args.considered ?? []).length > 0 && (
              <details>
                <summary>Units considered ({args.considered!.length}) and why each was not suitable</summary>
                <ul className="ops-list ops-list-compact">
                  {args.considered!.map((u) => <li key={u.id}><strong>{u.name}</strong>{u.distanceKm !== null ? ` · ${u.distanceKm} km straight-line` : ''}: {u.reasons.join('; ') || 'suitable'}</li>)}
                </ul>
              </details>
            )}
          </section>
        )
      })()}
    </Panel>
  )
}

// ---------------------------------------------------------------------------

function SandeshPanel({ incident }: { incident: IncidentView }) {
  const { now, snapshot } = useOps()
  const messages = incident.messages.slice().sort((a, b) => b.published_at.localeCompare(a.published_at))
  const failed = incident.actions.filter((a) => a.agent === 'SANDESH' && a.status !== 'executed')
  return (
    <Panel agent="SANDESH" title="SANDESH messages" subtitle="Citizen updates appear in the citizen's in-app notifications; nothing is sent by SMS or email" empty={messages.length === 0 && failed.length === 0} emptyText="No message has been recorded for this incident.">
      <ul className="ops-list">
        {messages.map((m) => (
          <li key={m.id}>
            <div className="ops-row">
              <span className="ops-tag">{m.audience}</span>
              {m.report_id && <code>to {m.report_id}</code>}
              <SimTag simulated={!!m.simulation_run_id} />
              <span className="ops-muted">{m.composed_by === 'llm' ? 'LLM-composed from verified facts' : 'template'} · published {ageLabel(m.published_at, now)}</span>
              {(() => { const d = messageDelivery(m, snapshot.notified); return <span className={`ops-tag ${d.tone === 'ok' ? 'ops-tag-ok' : ''}`}>{d.label}</span> })()}
            </div>
            <p>{m.body}</p>
          </li>
        ))}
      </ul>
      {failed.length > 0 && (
        <>
          <h3 className="ops-h3">Messages not sent</h3>
          <ul className="ops-list ops-list-compact">
            {failed.map((a) => <li key={a.id}><code>{a.action_type}</code> <ActionStatusTag status={a.status} /> {a.error?.message ?? a.error?.code ?? ''}</li>)}
          </ul>
        </>
      )}
    </Panel>
  )
}

/** What happened, where, and the few figures a responder needs first. Every value comes from the incident's reports. */
function IncidentHero({ incident }: { incident: IncidentView }) {
  const sum = (key: 'peopleAffected' | 'peopleTrapped' | 'vulnerablePeople') => {
    const values = incident.members.map((m) => m.report?.reportedImpacts?.[key]).filter((v): v is number => typeof v === 'number')
    return values.length ? values.reduce((a, b) => a + b, 0) : null
  }
  const place = [incident.location?.label, incident.location?.district].filter(Boolean).join(', ') || 'Location unknown'
  // TATPAR's recorded assessment first; the live recalculation only when none is recorded yet.
  const recorded = incident.primary?.analysis ?? null
  const analysis = incident.primary?.report?.analysis
  const score = recorded ? recorded.score : analysis ? analysis.score : null
  return (
    <div className="ops-spot ops-plain-card">
      <header className="ops-hero">
        <div>
          <p className="ops-row">
            <span className="ops-eyebrow">{incident.id}</span>
            <PriorityTag priority={incident.priority} /> <StatusTag status={incident.status} /> <SimTag simulated={incident.simulated} />
          </p>
          <h1>{incident.primary?.report?.summary ?? 'Primary report unavailable'}</h1>
          <p className="ops-hero-meta">
            <span><MapPin size={14} aria-hidden="true" />{place}</span>
            <span><People size={14} aria-hidden="true" />{incident.members.length} active report{incident.members.length === 1 ? '' : 's'}</span>
            <span><Clock size={14} aria-hidden="true" />opened <Age at={incident.row.created_at} /> · last activity <Age at={incident.lastActivityAt} /></span>
          </p>
        </div>
        <dl className="ops-hero-figures">
          <div><dt>Reported affected</dt><dd>{sum('peopleAffected') ?? '—'}</dd></div>
          <div><dt>Reported trapped</dt><dd className={sum('peopleTrapped') ? 'is-bad' : ''}>{sum('peopleTrapped') ?? '—'}</dd></div>
          <div><dt>TATPAR score</dt><dd title={recorded ? 'Recorded by TATPAR' : analysis ? 'Calculated now; not yet recorded' : undefined}>{score ?? '—'}</dd></div>
          <div><dt>Unit</dt><dd className="ops-hero-unit">{incident.activeOrder ? incident.activeOrder.unit_name : 'None assigned'}</dd></div>
        </dl>
      </header>
    </div>
  )
}

import { useCallback, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, CircleDashed, Clock3, FlaskConical, Inbox, Loader2, MapPinOff, Navigation, ShieldCheck } from 'lucide-react'
import { useOps } from './OpsContext'
import { actionPhrase, AGENT_IDENTITY } from './identity'
import { ops } from './data'
import { actionStatus, ageLabel, decisionSla, DISMISSAL_CATEGORIES, dispatchRange, IRREVERSIBLE_ACTIONS, isPendingDecision, type ActionRow, type DismissalCategory, type RangeFlag, type Snapshot, REPORTER_DISMISSAL_TEXT } from './model'

export function Panel({
  title, subtitle, actions, children, loading, error, empty, emptyText = 'Nothing to show.', className = '', agent,
}: {
  title: string
  /** Marks the panel as belonging to an agent: its glyph and hue. */
  agent?: string
  subtitle?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  loading?: boolean
  error?: string | null
  empty?: boolean
  emptyText?: string
  className?: string
}) {
  let body = children
  if (error) body = <p className="ops-state ops-state-error" role="alert"><AlertTriangle size={14} aria-hidden="true" /> {error}</p>
  else if (loading) body = <p className="ops-state" role="status"><Loader2 size={14} className="ops-spin" aria-hidden="true" /> Loading…</p>
  else if (empty) body = <p className="ops-state"><Inbox size={14} aria-hidden="true" /> {emptyText}</p>
  return (
    <section className={`ops-panel ${agent ? 'ops-panel-agent' : ''} ${className}`} data-agent={agent}>
      <header className="ops-panel-head">
        <div>
          <h2>{agent && AgentGlyph(agent)}{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {actions && <div className="ops-panel-actions">{actions}</div>}
      </header>
      <div className="ops-panel-body">{body}</div>
    </section>
  )
}

/** Loading/error state for a snapshot section. */
// eslint-disable-next-line react-refresh/only-export-components
export function useSection<K extends keyof Snapshot>(key: K): { data: NonNullable<Snapshot[K]> | null; loading: boolean; error: string | null } {
  const { snapshot, errors, loadedAt } = useOps()
  const data = snapshot[key] as NonNullable<Snapshot[K]> | null
  return { data, loading: loadedAt === null && !errors[key], error: errors[key] ? `Could not load ${String(key)}: ${errors[key]}` : null }
}

export function SimTag({ simulated }: { simulated: boolean }) {
  return simulated
    ? <span className="ops-tag ops-tag-sim" title="Simulated record: not a real emergency"><FlaskConical size={11} aria-hidden="true" /> SIMULATED</span>
    : <span className="ops-tag ops-tag-real">REAL</span>
}

export function PriorityTag({ priority }: { priority: string | null | undefined }) {
  if (!priority) return <span className="ops-tag">unassessed</span>
  return <span className={`ops-tag ops-pri ops-pri-${priority}`}>{priority.toUpperCase()}</span>
}

export function StatusTag({ status }: { status: string }) {
  return <span className={`ops-tag ops-status ops-status-${status}`}>{status.replace(/_/g, ' ')}</span>
}

export function ActionStatusTag({ status }: { status: string }) {
  const s = actionStatus(status)
  return <span className={`ops-tag ops-phase-${s.phase}`}>{s.label}</span>
}

export function Age({ at }: { at: string | null | undefined }) {
  const { now } = useOps()
  if (!at) return <span className="ops-muted">—</span>
  return <time dateTime={at} title={new Date(at).toLocaleString()}>{ageLabel(at, now)}</time>
}

export function Kpi({ label, value, tone = 'neutral', to, hint }: { label: string; value: ReactNode; tone?: 'neutral' | 'good' | 'warn' | 'bad'; to?: string; hint?: string }) {
  const body = (
    <>
      <span className="ops-kpi-value">{value}</span>
      <span className="ops-kpi-label">{label}</span>
      {hint && <span className="ops-kpi-hint">{hint}</span>}
    </>
  )
  return to
    ? <Link to={to} className={`ops-kpi ops-kpi-${tone}`}>{body}</Link>
    : <div className={`ops-kpi ops-kpi-${tone}`}>{body}</div>
}

export function Filter<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return (
    <label className="ops-filter">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  )
}

/** Link to an incident, keeping the current dataset mode. */
export function IncidentLink({ id, children }: { id: string; children?: ReactNode }) {
  const { mode } = useOps()
  return <Link className="ops-link" to={`/ops/incidents/${encodeURIComponent(id)}${mode === 'live_demo' ? '' : `?mode=${mode}`}`}>{children ?? id}</Link>
}

/** A text prompt followed by a confirm button: every consequential human action carries a reason. */
export function ReasonAction({
  label, placeholder = 'Reason (recorded in the audit trail)', confirmLabel, tone = 'primary', disabled, onSubmit, children, warning,
}: {
  label: string
  placeholder?: string
  confirmLabel?: string
  tone?: 'primary' | 'danger' | 'neutral'
  disabled?: boolean
  onSubmit: (reason: string) => Promise<string | null>
  children?: ReactNode
  /** Shown above the confirm button, e.g. that the step cannot be undone. */
  warning?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  if (!open) {
    return <button type="button" className={`ops-btn ops-btn-${tone}`} disabled={disabled} onClick={() => setOpen(true)}>{label}</button>
  }
  return (
    <form
      className="ops-reason"
      onSubmit={async (event) => {
        event.preventDefault()
        setPending(true)
        setError(null)
        const failure = await onSubmit(reason)
        setPending(false)
        if (failure) setError(failure)
        else { setOpen(false); setReason('') }
      }}
    >
      {children}
      <textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} rows={2} required aria-label={placeholder} />
      {warning && <p className="ops-irreversible" role="note"><AlertTriangle size={14} aria-hidden="true" /> {warning}</p>}
      <div className="ops-reason-buttons">
        <button type="submit" className={`ops-btn ops-btn-${tone}`} disabled={pending || !reason.trim()}>{pending ? 'Working…' : confirmLabel ?? label}</button>
        <button type="button" className="ops-btn ops-btn-ghost" onClick={() => { setOpen(false); setError(null) }}>Cancel</button>
      </div>
      {error && <p className="ops-state ops-state-error" role="alert">{error}</p>}
    </form>
  )
}

/**
 * Administrators only: close a report that needs no response. The server refuses reports
 * with a dispatch and primaries that still have linked reports; nothing is deleted.
 */
export function DismissReportAction({ reportId }: { reportId: string }) {
  const { run, mode, role } = useOps()
  const keyFor = useIdempotencyKeys()
  const [category, setCategory] = useState<DismissalCategory>('duplicate')
  if (role !== 'admin') return null
  return (
    <ReasonAction
      label="Dismiss report"
      tone="danger"
      placeholder="Why does this report need no response? (recorded, not shown to the reporter)"
      warning={<>The report closes without a dispatch. The reporter is told only: "Closed without sending a team: {REPORTER_DISMISSAL_TEXT[category]}." Waiting agent proposals for it are cancelled.</>}
      onSubmit={(reason) => run('dismiss', () => ops.dismissReport(reportId, category, reason,
        { idempotencyKey: keyFor(`dismiss:${reportId}:${category}:${reason.trim()}`), datasetMode: mode }))}
    >
      <label className="ops-filter">
        <span>Reason category</span>
        <select value={category} onChange={(e) => setCategory(e.target.value as DismissalCategory)}>
          {DISMISSAL_CATEGORIES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
    </ReasonAction>
  )
}

const GUARD_ICON = { pass: '✓', fail: '✕', uncertain: '?' } as const

/** An agent proposal awaiting a person. Approval runs the same authorised core function. */
export function DecisionCard({ action, incidentId }: { action: ActionRow; incidentId?: string | null }) {
  const { run, now, mode, snapshot } = useOps()
  const pending = isPendingDecision(action)
  const guards = action.guard_results ?? []
  const keyFor = useIdempotencyKeys()
  const range = dispatchRange(action)
  const sla = pending ? decisionSla(action.created_at, now) : null
  const unitId = (action.args as Record<string, unknown> | null)?.unitId
  const unitName = (snapshot.units ?? []).find((u) => u.id === unitId)?.name ?? (typeof unitId === 'string' ? unitId : null)
  const decide = (decision: 'approve' | 'reject', reason: string) =>
    run('decide', () => ops.decideAction(action.id, decision, reason, { idempotencyKey: keyFor(`${action.id}:${decision}:${reason.trim()}`), datasetMode: mode }))
  const newUnitId = (action.args as Record<string, unknown> | null)?.newUnitId
  const newUnitName = (snapshot.units ?? []).find((u) => u.id === newUnitId)?.name ?? (typeof newUnitId === 'string' ? newUnitId : null)
  const irreversible = action.action_type === 'raksha.reassign_unit'
    ? <>This replaces the current unit with <strong>{newUnitName ?? 'the proposed unit'}</strong> now and releases the first unit. It is recorded and can only be changed by another reassignment or a cancellation.</>
    : IRREVERSIBLE_ACTIONS.has(action.action_type)
    ? action.action_type === 'raksha.dispatch_unit'
      ? <>This sends <strong>{unitName ?? 'the proposed unit'}</strong> now. A dispatch cannot be undone: it can only be reassigned or resolved later, and every step is recorded.</>
      : <>Approving publishes this alert record. It cannot be withdrawn, only followed by a correction.</>
    : null
  return (
    <article className={`ops-decision ${pending ? 'ops-decision-open' : ''}`}>
      <header>
        <strong className="ops-decision-title">{actionPhrase(action.action_type)}</strong>
        <ActionStatusTag status={action.status} />
        {action.simulated && <SimTag simulated />}
        {sla && <span className={`ops-sla is-${sla.state}`} title="Time this decision has been waiting for a person"><Clock3 size={12} aria-hidden="true" />{sla.state === 'overdue' ? 'Overdue · ' : ''}waiting {sla.minutes < 60 ? `${sla.minutes} min` : `${Math.floor(sla.minutes / 60)} h ${sla.minutes % 60} min`}</span>}
      </header>
      {range && <RangeBadge range={range} unitName={unitName} />}
      <p className="ops-decision-target" data-agent={action.agent}>
        Proposed by <span className="ops-decision-agent">{action.agent}</span> · {ageLabel(action.created_at, now)}
        {incidentId && <> · incident <IncidentLink id={incidentId} /></>}
      </p>
      {action.rationale && <p>{action.rationale}</p>}
      {guards.length > 0 && (
        <ul className="ops-guards" aria-label="Safety checks">
          {guards.map((g, i) => (
            <li key={`${g.guard}-${i}`} className={`ops-guard-${g.result}`} title={g.detail ? JSON.stringify(g.detail) : undefined}>
              <span aria-hidden="true">{GUARD_ICON[g.result] ?? '·'}</span> {g.guard.replace(/_/g, ' ')}{g.result === 'uncertain' ? ' (unclear)' : g.result === 'fail' ? ' (failed)' : ''}
            </li>
          ))}
        </ul>
      )}
      <details className="ops-tech">
        <summary>Technical details</summary>
        <p><code>{action.action_type}</code> · target <code>{action.target_id}</code> · mode {action.resolved_mode} · status <code>{action.status}</code> · id <code>{action.id}</code></p>
      </details>
      {action.decision_reason && <p className="ops-muted">Decision: {action.decision_reason}</p>}
      {action.error?.code && action.status === 'failed' && <p className="ops-state-error">Failed: {action.error.message ?? action.error.code}</p>}
      {pending && (
        <div className="ops-decision-buttons">
          <ReasonAction label="Approve" confirmLabel={irreversible ? 'Approve: this cannot be undone' : 'Approve and run'} placeholder="Why approve? (recorded)" warning={irreversible} disabled={range?.kind === 'no_unit'} onSubmit={(reason) => decide('approve', reason)} />
          <ReasonAction label="Reject" tone="danger" placeholder="Why reject? (recorded)" onSubmit={(reason) => decide('reject', reason)} />
        </div>
      )}
    </article>
  )
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warn'; children: ReactNode }) {
  return (
    <p className={`ops-notice ops-notice-${tone}`}>
      {tone === 'warn' ? <AlertTriangle size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />} {children}
    </p>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="ops-state"><CircleDashed size={14} aria-hidden="true" /> {children}</p>
}

function AgentGlyph(agent: string) {
  const Icon = AGENT_IDENTITY[agent]?.icon
  return Icon ? <Icon size={15} className="ops-panel-glyph" aria-hidden="true" /> : null
}

/**
 * One idempotency key per request: the same request (same signature) keeps its
 * key, so a retry after a dropped connection replays the first result instead
 * of running twice; a changed request gets a new key.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useIdempotencyKeys() {
  const keys = useRef(new Map<string, string>())
  return useCallback((signature: string) => {
    let key = keys.current.get(signature)
    if (!key) {
      key = `ops-${crypto.randomUUID()}`
      keys.current.set(signature, key)
    }
    return key
  }, [])
}

/** Distance and range of a dispatch proposal, stated plainly; never inferred when unknown. */
export function RangeBadge({ range, unitName }: { range: RangeFlag; unitName?: string | null }) {
  if (range.kind === 'no_unit') {
    return <p className="ops-range is-bad"><MapPinOff size={13} aria-hidden="true" /> No suitable unit is available. Assign one from the incident.</p>
  }
  if (range.kind === 'unknown') {
    return <p className="ops-range is-warn"><MapPinOff size={13} aria-hidden="true" /> Distance unknown: {unitName ?? 'the unit'} or the incident has no recorded position. Confirm by radio before approving.</p>
  }
  if (range.kind === 'out_of_range') {
    return <p className="ops-range is-bad"><Navigation size={13} aria-hidden="true" /> {range.km} km away: outside the {range.limitKm} km dispatch range.</p>
  }
  return <p className="ops-range is-ok"><Navigation size={13} aria-hidden="true" /> {range.km} km away · within the {range.limitKm} km range</p>
}

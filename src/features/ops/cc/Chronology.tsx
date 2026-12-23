import { useOps } from '../OpsContext'
import { actionPhrase } from '../identity'
import { actionStatus, type ActionRow, type IncidentView } from '../model'
import type { LifecycleStage, StageKey } from './model'
import { Mark, SectionHead } from './parts'
import { clock } from './format'

const STATE_WORD = { done: 'Done', waiting: 'Waiting for a person', refused: 'Refused', not_yet: 'Not yet' } as const

/** The record behind a stage, as stored: the audit view. */
function Source({ stage, incident }: { stage: LifecycleStage; incident: IncidentView }) {
  const { snapshot } = useOps()
  const src = stage.source
  if (!src) return <p className="cx-quiet">{stage.state === 'not_yet' ? 'This has not happened yet, so there is no record.' : 'No stored record for this stage.'}</p>
  if (src.kind === 'action') {
    const a = incident.actions.find((x) => x.id === src.id) ?? (snapshot.actions ?? []).find((x) => x.id === src.id) as ActionRow | undefined
    if (!a) return <p className="cx-quiet">Action {src.id} is not in the loaded data.</p>
    return (
      <div className="cx-audit">
        <p><strong>{actionPhrase(a.action_type)}</strong> · {a.agent} · <code>{a.action_type}</code></p>
        <dl className="cx-kv">
          <div><dt>Status</dt><dd>{actionStatus(a.status).label}</dd></div>
          <div><dt>Policy</dt><dd>{a.resolved_mode}</dd></div>
          <div><dt>Proposed</dt><dd>{clock(a.created_at)}</dd></div>
          {a.decided_at && <div><dt>Decided</dt><dd>{clock(a.decided_at)}{stage.actor ? ` · ${stage.actor}` : ''}</dd></div>}
          {a.decision_reason && <div><dt>Reason</dt><dd>“{a.decision_reason}”</dd></div>}
          <div><dt>Record</dt><dd><code>{a.id}</code></dd></div>
        </dl>
        {(a.guard_results ?? []).length > 0 && (
          <ul className="cx-guards" aria-label="Safety checks">
            {a.guard_results.map((g, i) => <li key={`${g.guard}-${i}`} className={`is-${g.result}`}>{g.result === 'pass' ? '✓' : g.result === 'fail' ? '✕' : '?'} {g.guard.replace(/_/g, ' ')}</li>)}
          </ul>
        )}
      </div>
    )
  }
  if (src.kind === 'order') {
    const o = incident.orders.find((x) => x.id === src.id)
    if (!o) return <p className="cx-quiet">Order {src.id} is not in the loaded data.</p>
    return (
      <div className="cx-audit">
        <p><strong>{o.unit_name}</strong> · order <code>{o.id}</code></p>
        <dl className="cx-kv">
          <div><dt>Status</dt><dd>{o.status.replace(/_/g, ' ')}</dd></div>
          <div><dt>Dispatched</dt><dd>{clock(o.dispatched_at)} by {o.assigned_by}</dd></div>
          <div><dt>Brief</dt><dd>{o.mission_brief}</dd></div>
        </dl>
      </div>
    )
  }
  if (src.kind === 'report') {
    const r = incident.members.find((m) => m.report?.id === src.id)?.report
    return (
      <div className="cx-audit">
        <p><strong>{r?.summary ?? src.id}</strong> · <code>{src.id}</code></p>
        {r && (
          <dl className="cx-kv">
            <div><dt>Received</dt><dd>{clock(r.createdAt)}</dd></div>
            <div><dt>Source</dt><dd>{r.provenance.sourceLabel ?? r.originKind.replace(/_/g, ' ')}</dd></div>
            <div><dt>Verification</dt><dd>{r.verificationStatus}</dd></div>
          </dl>
        )}
      </div>
    )
  }
  return <p className="cx-quiet">Incident {incident.id} is {incident.status.replace(/_/g, ' ')}.</p>
}

/**
 * 04: the lifecycle of the selected incident. Only stages that happened are filled; a stage held
 * for a person is marked as waiting, and a refusal is shown as a refusal. Select a stage for its record.
 */
export default function Chronology({ incident, stages, active, onActive, note }: {
  note?: string
  incident: IncidentView | null
  stages: LifecycleStage[]
  active: StageKey | null
  onActive: (k: StageKey | null) => void
}) {
  const current = stages.find((s) => s.key === active) ?? null
  const started = stages.filter((s) => s.at).map((s) => Date.parse(s.at!)).sort((a, b) => a - b)
  const elapsed = started.length > 1 ? Math.round((started[started.length - 1] - started[0]) / 60_000) : null
  return (
    <section className="cx-panel cx-chrono" aria-labelledby="cx-chrono-title">
      <SectionHead no="04" title="Operational chronology" id="cx-chrono-title"
        aside={incident ? `${incident.id}${elapsed !== null ? ` · ${elapsed} min first to last record` : ''}` : 'Select an incident'} />
      {!incident ? <p className="cx-state">{note ?? 'Select an incident to follow it from report to resolution.'}</p> : (
        <div className="cx-chrono-body">
          <ol className="cx-rail">
            {stages.map((s, i) => (
              <li key={s.key} className={`is-${s.state}`}>
                <button type="button" aria-pressed={active === s.key} onClick={() => onActive(active === s.key ? null : s.key)}
                  aria-label={`${s.label}: ${STATE_WORD[s.state]}${s.at ? ` at ${clock(s.at)}` : ''}`}>
                  <span className="cx-rail-mark" aria-hidden="true"><i /><b /></span>
                  <span className="cx-rail-no">{String(i + 1).padStart(2, '0')}</span>
                  <span className="cx-rail-label">{s.label}</span>
                  <span className="cx-rail-time">{s.at ? clock(s.at) : s.state === 'waiting' ? 'Awaiting person' : '—'}</span>
                  <span className="cx-rail-detail">{s.actor ? `${s.actor} · ` : ''}{s.detail}</span>
                </button>
              </li>
            ))}
          </ol>
          {current && (
            <div className="cx-chrono-detail" role="region" aria-label={`${current.label} record`}>
              <p className="cx-kicker">{current.label} · <Mark tone={current.state === 'done' ? 'ok' : current.state === 'waiting' ? 'wait' : current.state === 'refused' ? 'bad' : 'plain'}>{STATE_WORD[current.state]}</Mark></p>
              <Source stage={current} incident={incident} />
            </div>
          )}
        </div>
      )}
    </section>
  )
}

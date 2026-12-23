import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { RadioTower } from 'lucide-react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import type { ActionRow, CheckinAnswer, QuietAreaRow } from '../model'
import { Age, DecisionCard, IncidentLink, Panel, ReasonAction } from '../ui'

const QUIET_ACTIONS = ['niriksha.flag_quiet_area', 'tatpar.assess_quiet_area', 'raksha.suggest_area_check', 'sandesh.area_checkin']
const STEP_LABEL: Record<string, string> = {
  'niriksha.flag_quiet_area': 'NIRIKSHA flagged the gap',
  'tatpar.assess_quiet_area': 'TATPAR rated its significance',
  'raksha.suggest_area_check': 'RAKSHA suggested a team for a check',
  'sandesh.area_checkin': 'SANDESH drafted a check-in',
}
const STATUS_WORD: Record<string, string> = { executed: 'done', escalated: 'for review', awaiting_approval: 'waiting for you', failed: 'refused', rejected: 'rejected', shadowed: 'shadow' }
const ANSWER = { yes: 'Safe', no: 'Needs help', unsure: 'Not sure' } as const
const SIG_TAG = { high: 'ops-tag-bad', moderate: 'ops-tag-warn', low: '' } as const

/** The open quiet areas visible in the current dataset (their incident is on the board). */
function useQuietAreas(): QuietAreaRow[] {
  const { snapshot, incidents } = useOps()
  const visible = new Set(incidents.map((i) => i.id))
  return (snapshot.quietAreas ?? []).filter((q) => q.evidence.incidentIds.some((id) => visible.has(id)))
}

function stepsFor(area: QuietAreaRow, actions: ActionRow[]): ActionRow[] {
  return actions
    .filter((a) => QUIET_ACTIONS.includes(a.action_type) && a.target_id === area.latest_report_id)
    .sort((a, b) => QUIET_ACTIONS.indexOf(a.action_type) - QUIET_ACTIONS.indexOf(b.action_type))
}

function Checkins({ areaId, refreshKey }: { areaId: number; refreshKey: number | null }) {
  const [answers, setAnswers] = useState<CheckinAnswer[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    ops.quietAreaCheckins(areaId)
      .then((a) => { if (live) { setAnswers(a ?? []); setError(null) } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load') })
    return () => { live = false }
  }, [areaId, refreshKey])
  if (error) return <p className="ops-muted">{error}</p>
  if (!answers || answers.length === 0) return <p className="ops-muted">No check-in sent yet.</p>
  return (
    <ul className="ops-list ops-list-compact">
      {answers.map((a) => (
        <li key={a.reportId}><code>{a.reportId}</code>{' '}
          {a.answer ? <span className={`ops-tag ${a.answer === 'no' ? 'ops-tag-bad' : a.answer === 'yes' ? 'ops-tag-ok' : ''}`}>{ANSWER[a.answer]}</span> : <span className="ops-muted">asked, no answer yet</span>}
        </li>
      ))}
    </ul>
  )
}

function QuietAreaCard({ area }: { area: QuietAreaRow }) {
  const { snapshot, now, run, loadedAt } = useOps()
  const ev = area.evidence
  const quietFor = Math.max(ev.quietMinutes, Math.floor((now - Date.parse(ev.lastReportAt)) / 60000))
  const steps = stepsFor(area, snapshot.actions ?? [])
  const pending = steps.filter((s) => s.status === 'awaiting_approval')
  const known = [
    `${ev.reportCount} reports, then nothing for ${quietFor} min`,
    ev.lastKnownTrapped ? `last known: ${ev.lastKnownTrapped} people trapped` : null,
    ev.risk ? `${ev.risk.level} environmental risk${ev.risk.distanceKm != null ? `, ${ev.risk.distanceKm} km away` : ' in the district'}${ev.risk.kind === 'model_estimate' ? ' (model estimate)' : ''}` : null,
    ...ev.access.map((a) => a.kind === 'blocked_road_report' ? `road reported blocked (${a.reportId})` : `team ${a.unitId} reported blocked`),
  ].filter(Boolean) as string[]
  return (
    <article className="ops-card" id={`quiet-${area.id}`}>
      <header className="ops-row">
        <RadioTower size={15} aria-hidden="true" />
        <strong>{area.locality}, {area.district} went quiet</strong>
        <span className={`ops-tag ${area.status === 'open' ? 'ops-tag-warn' : area.status === 'heard_from' ? 'ops-tag-ok' : ''}`}>
          {area.status === 'open' ? 'Information gap' : area.status === 'heard_from' ? 'Heard from' : 'Closed'}
        </span>
        {area.significance && <span className={`ops-tag ${SIG_TAG[area.significance]}`}>{area.significance} significance</span>}
        {ev.incidentIds.map((id) => <IncidentLink key={id} id={id} />)}
        <span className="ops-muted">flagged <Age at={area.flagged_at} /></span>
      </header>
      <div className="ops-compare">
        <div><p className="ops-muted">Known</p><ul className="ops-list ops-list-compact">{known.map((k) => <li key={k}>{k}</li>)}</ul></div>
        <div><p className="ops-muted">Not known</p><ul className="ops-list ops-list-compact">{ev.unknown.map((k) => <li key={k}>{k}</li>)}</ul>
          <p className="ops-muted">Not a confirmed emergency. Clears when: {ev.clearsWhen.join('; ')}.</p></div>
      </div>
      {area.status_reason && <p className="ops-muted">{area.status === 'closed' ? 'Closed' : 'Update'}: {area.status_reason}</p>}
      <ol className="ops-list ops-list-compact">
        {steps.map((s) => (
          <li key={s.id}><strong>{STEP_LABEL[s.action_type]}</strong> <span className="ops-tag">{STATUS_WORD[s.status] ?? s.status}</span>
            <span className="ops-muted"> {s.rationale}</span></li>
        ))}
      </ol>
      {pending.map((a) => <DecisionCard key={a.id} action={a} incidentId={ev.incidentId} />)}
      <p className="ops-muted"><strong>Check-in answers</strong></p>
      <Checkins areaId={area.id} refreshKey={loadedAt} />
      {area.status !== 'closed' && (
        <div className="ops-card-actions">
          <ReasonAction label="Close flag" tone="neutral" placeholder="What did you find out? (recorded)" onSubmit={(note) => run('close quiet area', () => ops.closeQuietArea(area.id, note))} />
        </div>
      )}
    </article>
  )
}

/** The silence NIRIKSHA waits for before flagging, and (administrators) an audited way to change it. */
function QuietWait() {
  const { snapshot, role, run } = useOps()
  const policy = (snapshot.policies ?? []).find((p) => p.action_type === 'niriksha.flag_quiet_area')
  const current = Number((policy?.guards as Record<string, unknown> | undefined)?.quiet_minutes ?? 60)
  const [minutes, setMinutes] = useState(current)
  if (!policy) return null
  return (
    <div className="ops-row">
      <span className="ops-muted">Flags an area after <strong>{current} min</strong> of silence (plus the other conditions).</span>
      {role === 'admin' && (
        <ReasonAction label="Change wait" tone="neutral" placeholder="Why change it? (recorded)"
          onSubmit={(reason) => run('change quiet-area wait', () => ops.setQuietWait(minutes, reason))}>
          <label className="ops-muted">Minutes (5 to 240){' '}
            <input type="number" min={5} max={240} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: '5rem' }} />
          </label>
        </ReasonAction>
      )}
    </div>
  )
}

/** NIRIKSHA's quiet areas: where reports stopped while conditions or access got worse. */
export function QuietAreasPanel() {
  const { loadedAt, errors } = useOps()
  const areas = useQuietAreas()
  const open = areas.filter((a) => a.status !== 'closed')
  const closed = areas.filter((a) => a.status === 'closed').slice(0, 5)
  return (
    <Panel title="Quiet areas" agent="NIRIKSHA"
      subtitle="Places that were reporting and went silent while risk or access got worse. Silence alone never flags; a flag is a reason to find out, not proof of danger or of safety. Nothing here sends a team."
      loading={loadedAt === null} error={errors.quietAreas ?? null}>
      <div className="ops-stack">
        <QuietWait />
        {areas.length === 0 && <p className="ops-muted">No area has gone quiet.</p>}
        {open.map((a) => <QuietAreaCard key={a.id} area={a} />)}
        {closed.length > 0 && (
          <details className="ops-details">
            <summary>{closed.length} closed recently</summary>
            <div className="ops-stack">{closed.map((a) => <QuietAreaCard key={a.id} area={a} />)}</div>
          </details>
        )}
      </div>
    </Panel>
  )
}

/** One line on the Command Centre when an area has gone quiet. */
export function QuietAreasStrip() {
  const open = useQuietAreas().filter((a) => a.status === 'open')
  if (open.length === 0) return null
  return (
    <p className="ops-quiet-strip" role="status">
      <RadioTower size={14} aria-hidden="true" />{' '}
      {open.map((a, i) => (
        <span key={a.id}>{i > 0 ? ' · ' : ''}<strong>{a.locality}</strong> went quiet {a.evidence.quietMinutes}+ min ago{a.significance ? ` (${a.significance} information gap)` : ''}</span>
      ))}{' '}
      <Link to="/ops/niriksha#quiet">Review</Link>
    </p>
  )
}

import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Ban, BadgeCheck, CircleHelp, Clock3, GitMerge, History, MapPin, MessageSquareDashed, Package, Radio, Route, TriangleAlert, Users, X } from 'lucide-react'
import AgentGlyph from '../AgentGlyph'
import SituationMap from '../SituationMap'
import { actionPhrase, SEVERITY_COLOUR } from '../identity'
import {
  AGENT_ORDER, agentGlyphState, buildTimeline, compareIncidents, decisionSla, dispatchRange, distanceKm, FIELD_STATUS_LABEL, fieldReportsFor, inScope,
  hasContradictingReview, hasUnverifiedReporter, isPendingDecision, isTeamBlocked, latestFieldStatus, messageDelivery, summariseAgents, suppliesFor, unitPosition, type ActionRow, type IncidentView, type UnitRow,
} from '../model'
import { useOps } from '../OpsContext'
import { Age, DecisionCard, PriorityTag, RangeBadge, SimTag } from '../ui'

const STAGE: Record<string, string> = {
  pending_dispatch: 'awaiting dispatch', dispatched: 'dispatched', en_route: 'on the way', on_scene: 'on scene', operation_underway: 'operation under way',
}
const stage = (status: string) => STAGE[status] ?? status.replace(/_/g, ' ')
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Small vector priority shape, the same shapes as the map markers. */
function PriorityShape({ priority }: { priority: string | null }) {
  const c = SEVERITY_COLOUR[priority ?? ''] ?? '#9aa7a0'
  return (
    <svg className="cc-shape" width="16" height="16" viewBox="0 0 32 32" aria-hidden="true">
      {priority === 'critical' ? <path d="M16 3 L29 16 L16 29 L3 16 Z" fill={c} />
        : priority === 'high' ? <path d="M16 4 L29 27 H3 Z" fill={c} />
        : <circle cx="16" cy="16" r={priority === 'medium' ? 10 : 7} fill={c} />}
    </svg>
  )
}

export default function CommandCentre() {
  const { incidents, snapshot, scope, loadedAt, errors, now, mode } = useOps()
  const loading = loadedAt === null
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const open = useMemo(() => incidents.filter((i) => inScope(i.simulated, scope) && i.open).sort(compareIncidents), [incidents, scope])
  const units = useMemo(() => (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope)), [snapshot.units, scope])
  const decisions = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(a.simulated, scope))
  const heldIds = useMemo(() => new Set(open.filter((i) => i.pendingDecisions.length > 0 || i.candidates.some((c) => c.decision === 'pending')).map((i) => i.id)), [open])
  const unlocated = open.filter((i) => typeof i.location?.latitude !== 'number').length

  // Triage: decisions first (oldest first), then urgent incidents with no team, then the rest.
  const queue = useMemo(() => {
    const oldestDecision = (i: IncidentView) => i.pendingDecisions.map((a) => a.created_at).sort()[0] ?? null
    const group = (i: IncidentView) => (i.pendingDecisions.length > 0 ? 0 : !i.activeOrder && (i.priority === 'critical' || i.priority === 'high') ? 1 : 2)
    return [...open].sort((a, b) => group(a) - group(b)
      || (group(a) === 0 ? (oldestDecision(a) ?? '').localeCompare(oldestDecision(b) ?? '') : 0)
      || compareIncidents(a, b))
  }, [open])
  const selected = open.find((i) => i.id === selectedId) ?? incidents.find((i) => i.id === selectedId) ?? null

  return (
    <div className={`ops-page cc ${selected ? 'has-drawer' : ''}`}>
      <StatusStrip loading={loading} decisionsCount={decisions.length} />

      <section className="cc-work" aria-label="Operations">
        <aside className="cc-queue" aria-label="Triage queue">
          <header className="cc-queue-head">
            <h2>Triage queue</h2>
            <span>{loading ? '…' : `${open.length} open`}</span>
          </header>
          {errors.incidents && <p className="ops-state ops-state-error">Incidents could not be loaded: {errors.incidents}</p>}
          <ol className="cc-queue-list">
            {queue.map((i) => (
              <li key={i.id}>
                <QueueItem incident={i} units={units} now={now} selected={i.id === selectedId} onSelect={() => setSelectedId(i.id === selectedId ? null : i.id)} />
              </li>
            ))}
            {!loading && queue.length === 0 && <li className="cc-empty">No open incidents in this dataset.</li>}
          </ol>
        </aside>

        <div className="cc-map">
          <SituationMap incidents={open} units={units} selectedId={selectedId} heldIds={heldIds} onSelect={setSelectedId} layoutKey={selected ? 'drawer' : 'none'} />
          <MapKey unlocated={unlocated} mode={mode} />
        </div>

        {selected && <IncidentDrawer key={selected.id} incident={selected} units={units} onClose={() => setSelectedId(null)} />}
      </section>
    </div>
  )
}

/** Server figures and agent state, above the map: never on top of it. */
function StatusStrip({ loading, decisionsCount }: { loading: boolean; decisionsCount: number }) {
  const { snapshot, errors, now, mode } = useOps()
  const s = snapshot.situation
  const health = snapshot.health
  const summaries = summariseAgents(snapshot, now)
  const heldBy = (agent: string) => (snapshot.actions ?? []).filter((a) => a.agent === agent && isPendingDecision(a)).length
  const v = (n: number | undefined) => (loading || n === undefined ? '–' : n)
  const orchestratorState = !health || !health.automationLive ? 'degraded' : decisionsCount > 0 ? 'held' : 'healthy'
  return (
    <section className="cc-status" aria-label="Situation summary">
      <div className="cc-title">
        <p className="ops-eyebrow">Udupi district · {mode === 'live_demo' ? 'live' : mode === 'replay' ? 'replay (simulated)' : 'QA: all data'}</p>
        <h1>Flood response</h1>
      </div>
      {errors.situation ? <p className="ops-state ops-state-error">Figures unavailable: {errors.situation}</p> : (
        <dl className="cc-figures" title={s ? `Computed by the server at ${new Date(s.computedAt).toLocaleTimeString()}` : undefined}>
          <div className="is-critical"><dt>Critical</dt><dd>{v(s?.incidents.critical)}</dd></div>
          <div className="is-high"><dt>High</dt><dd>{v(s?.incidents.high)}</dd></div>
          <div><dt>Open incidents</dt><dd>{v(s?.incidents.open)}</dd></div>
          <div><dt>Units ready</dt><dd>{v(s?.units.available)}<small>/{v(s?.units.total)}</small></dd></div>
          <div><dt>Deployed</dt><dd>{v(s?.units.deployed)}</dd></div>
          <div><dt>Maintenance</dt><dd>{v(s?.units.maintenance)}</dd></div>
          <div className={s?.pendingDecisions ? 'is-held' : ''}><dt>Decisions waiting</dt><dd>{v(s?.pendingDecisions)}</dd></div>
        </dl>
      )}
      {s && !s.invariant.ok && (
        <p className="cc-invariant" role="alert">
          <TriangleAlert size={14} aria-hidden="true" /> Unit records disagree: {s.invariant.unitsWithOrderNotDeployed.length > 0
            ? `${s.invariant.unitsWithOrderNotDeployed.join(', ')} ${s.invariant.unitsWithOrderNotDeployed.length === 1 ? 'has' : 'have'} an active order but ${s.invariant.unitsWithOrderNotDeployed.length === 1 ? 'is' : 'are'} not marked deployed`
            : 'active orders exceed deployed units'}. Check before dispatching.
        </p>
      )}
      <div className="cc-agents" aria-label="Agents">
        {AGENT_ORDER.map((agent) => {
          const summary = summaries.find((a) => a.agent === agent)!
          const held = heldBy(agent)
          const state = agentGlyphState(summary, held)
          const detail = agent === 'SANDESH' ? 'in-app only, no SMS'
            : state === 'held' ? `${held} waiting` : state === 'degraded' ? (summary.heartbeat !== 'live' ? 'no heartbeat' : 'failed work') : undefined
          return <Link key={agent} to={`/ops/${agent.toLowerCase()}`} className="cc-agent-link"><AgentGlyph agent={agent} state={state} detail={detail} /></Link>
        })}
        <Link to="/ops/orchestrator" className="cc-agent-link">
          <AgentGlyph agent="ORCHESTRATOR" state={orchestratorState}
            detail={!health ? 'state unknown' : !health.automationLive ? health.effectiveMode : decisionsCount ? `${decisionsCount} waiting` : health.effectiveMode} />
        </Link>
      </div>
    </section>
  )
}

function QueueItem({ incident: i, units, now, selected, onSelect }: { incident: IncidentView; units: UnitRow[]; now: number; selected: boolean; onSelect: () => void }) {
  const report = i.primary?.report
  const decision = i.pendingDecisions.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  const sla = decision ? decisionSla(decision.created_at, now) : null
  const range = decision ? dispatchRange(decision) : null
  const review = i.candidates.some((c) => c.decision === 'pending')
  const order = i.activeOrder
  const unit = order ? units.find((u) => u.id === order.unit_id) : undefined
  const { snapshot } = useOps()
  const blocked = order ? isTeamBlocked(snapshot.field, order.id) : false
  return (
    <button type="button" className={`cc-item ${selected ? 'is-selected' : ''} ${decision ? 'is-held' : ''}`} onClick={onSelect} aria-pressed={selected}>
      <span className="cc-item-head">
        <PriorityShape priority={i.priority} />
        <strong>{report?.summary ?? i.id}</strong>
      </span>
      <span className="cc-item-meta"><MapPin size={12} aria-hidden="true" />{i.location?.locality ?? 'Location not reported'} · <Age at={i.row.created_at} />{i.members.length > 1 && <> · <GitMerge size={12} aria-hidden="true" />{i.members.length} reports</>}</span>
      <span className="cc-badges">
        <PriorityTag priority={i.priority} />
        {report?.verificationStatus === 'verified'
          ? <span className="cc-badge is-ok"><BadgeCheck size={12} aria-hidden="true" />Verified</span>
          : <span className="cc-badge is-warn"><CircleHelp size={12} aria-hidden="true" />Not verified</span>}
        {review && (hasContradictingReview(i.candidates)
          ? <span className="cc-badge is-bad"><GitMerge size={12} aria-hidden="true" />Contradicting report: review</span>
          : <span className="cc-badge is-held"><GitMerge size={12} aria-hidden="true" />Possible duplicate: review</span>)}
        {order
          ? <span className="cc-badge is-ok"><Route size={12} aria-hidden="true" />{order.unit_name} {stage(order.status)} · {etaText(order, unit, i)}</span>
          : <span className="cc-badge is-bad"><Users size={12} aria-hidden="true" />No team</span>}
        {blocked && <span className="cc-badge is-bad"><Ban size={12} aria-hidden="true" />Team blocked</span>}
        {hasUnverifiedReporter(snapshot.unverified, i.members) && <span className="cc-badge is-warn"><CircleHelp size={12} aria-hidden="true" />Public report · identity unverified</span>}
        {decision && sla && (
          <span className={`cc-badge is-held is-${sla.state}`}><Clock3 size={12} aria-hidden="true" />{actionPhrase(decision.action_type)}: waiting {sla.minutes < 60 ? `${sla.minutes} min` : `${Math.floor(sla.minutes / 60)} h`}</span>
        )}
        {range && range.kind !== 'in_range' && (
          <span className={`cc-badge ${range.kind === 'unknown' ? 'is-warn' : 'is-bad'}`}><TriangleAlert size={12} aria-hidden="true" />
            {range.kind === 'unknown' ? 'Distance unknown' : range.kind === 'no_unit' ? 'No suitable unit' : `Out of range (${range.km} km)`}</span>
        )}
        {i.simulated && <SimTag simulated />}
      </span>
    </button>
  )
}

/** ETA is never estimated: no source records one. Distance is stated when both positions are known. */
function etaText(order: { unit_id: string }, unit: UnitRow | undefined, i: IncidentView) {
  const from = unit ? unitPosition(unit) : null
  const to = typeof i.location?.latitude === 'number' && typeof i.location?.longitude === 'number' ? [i.location.latitude, i.location.longitude] as [number, number] : null
  void order
  return from && to ? `${distanceKm(from, to).toFixed(1)} km · no ETA reported` : 'no ETA reported'
}

function MapKey({ unlocated, mode }: { unlocated: number; mode: string }) {
  return (
    <div className="cc-key" aria-label="Map key">
      <span><svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 3 L29 16 L16 29 L3 16 Z" fill={SEVERITY_COLOUR.critical} /></svg>Critical</span>
      <span><svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 4 L29 27 H3 Z" fill={SEVERITY_COLOUR.high} /></svg>High</span>
      <span><svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="10" fill={SEVERITY_COLOUR.medium} /></svg>Medium</span>
      <span><svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="7" fill={SEVERITY_COLOUR.low} /></svg>Low</span>
      <span><svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13" fill="none" stroke="#f2c55c" strokeWidth="3" strokeDasharray="5 4" /></svg>Held for a person</span>
      <span><svg width="13" height="13" viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="none" stroke="#9fe3c0" strokeWidth="2" /></svg>Unit ready</span>
      <span><svg width="13" height="13" viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="#cfe8dc" /></svg>Unit deployed</span>
      <span><svg width="13" height="13" viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="none" stroke="#7b8a82" strokeWidth="1.6" /><path d="M5 13 13 5" stroke="#7b8a82" strokeWidth="1.6" /></svg>Maintenance</span>
      {mode !== 'live_demo' && <span><svg width="13" height="13" viewBox="0 0 18 18" aria-hidden="true"><rect x="2.5" y="2.5" width="13" height="13" rx="3" fill="none" stroke="#f5b754" strokeWidth="2" strokeDasharray="2.5 2" /></svg>Simulated</span>}
      {unlocated > 0 && <span className="cc-key-note">{plural(unlocated, 'incident')} without coordinates: listed in the queue, not placed on the map</span>}
    </div>
  )
}

function IncidentDrawer({ incident, units, onClose }: { incident: IncidentView; units: UnitRow[]; onClose: () => void }) {
  const { snapshot } = useOps()
  const report = incident.primary?.report
  const impacts = incident.members.map((m) => m.report?.reportedImpacts).filter(Boolean)
  const total = (k: 'peopleAffected' | 'peopleTrapped') => impacts.reduce((n, x) => n + (x?.[k] ?? 0), 0)
  const order = incident.activeOrder
  const unit = order ? units.find((u) => u.id === order.unit_id) : undefined
  const lastLog = order?.field_logs?.length ? order.field_logs[order.field_logs.length - 1] : null
  const fieldLatest = latestFieldStatus(snapshot.field, order?.id)
  const fieldHistory = fieldReportsFor(snapshot.field, order?.id).slice(0, 4)
  const supplies = suppliesFor(snapshot.field, order?.unit_id)
  const timeline = buildTimeline(incident, snapshot.events ?? []).slice(-14).reverse()
  const chains = correlationChains(incident.actions)
  return (
    <aside className="cc-drawer" aria-label={`Incident ${incident.id}`}>
      <header className="cc-drawer-head">
        <p className="cc-drawer-meta"><PriorityTag priority={incident.priority} /><span>{incident.id}</span>{incident.simulated && <SimTag simulated />}</p>
        <button type="button" className="cc-close" onClick={onClose} aria-label="Close incident"><X size={16} /></button>
      </header>
      <h2>{report?.summary ?? incident.id}</h2>
      <p className="cc-drawer-place"><MapPin size={13} aria-hidden="true" />{incident.location?.label ?? incident.location?.locality ?? 'Location not reported'}{incident.location?.taluk ? `, ${incident.location.taluk}` : ''} · opened <Age at={incident.row.created_at} /></p>

      <dl className="cc-facts">
        <div><dt>Reports</dt><dd>{incident.members.length}</dd></div>
        <div><dt>People affected</dt><dd>{impacts.length ? total('peopleAffected') : '—'}</dd></div>
        <div><dt>Trapped</dt><dd className={total('peopleTrapped') ? 'is-bad' : ''}>{impacts.length ? total('peopleTrapped') : '—'}</dd></div>
        <div><dt>Verification</dt><dd className="cc-facts-word">{report?.verificationStatus === 'verified' ? 'Verified' : 'Not verified'}</dd></div>
        {hasUnverifiedReporter(snapshot.unverified, incident.members) && <div><dt>Reporter</dt><dd className="cc-facts-word">Public report, identity unverified</dd></div>}
      </dl>

      <section className="cc-drawer-section">
        <h3>Response</h3>
        {order ? (
          <p className="cc-response is-covered"><Route size={15} aria-hidden="true" /><span><strong>{order.unit_name}</strong> is {stage(order.status)}. {etaText(order, unit, incident)}.{lastLog && <> Latest field note: “{lastLog.text}”</>}</span></p>
        ) : (
          <p className="cc-response is-uncovered"><Users size={15} aria-hidden="true" /><span><strong>No team assigned.</strong> {report?.verificationStatus === 'verified' ? 'Verified and ready for dispatch.' : 'Verify the report before dispatching.'}</span></p>
        )}
      </section>

      {order && (fieldHistory.length > 0 || supplies) && (
        <section className="cc-drawer-section">
          <h3>From the field <span className="cc-honest">reported by the team</span></h3>
          {fieldLatest?.status === 'blocked' && (
            <p className="cc-response is-uncovered"><Ban size={15} aria-hidden="true" /><span><strong>Team blocked.</strong> {fieldLatest.note} · {fieldLatest.actor_label}, <Age at={fieldLatest.created_at} /></span></p>
          )}
          {fieldHistory.length > 0 && (
            <ul className="cc-field">
              {fieldHistory.map((f) => (
                <li key={f.id} className={f.status === 'blocked' ? 'is-bad' : ''}>
                  <Radio size={12} aria-hidden="true" /><strong>{FIELD_STATUS_LABEL[f.status]}</strong>
                  {f.rescued_count !== null && <> · {plural(f.rescued_count, 'person', 'people')} rescued</>}
                  {f.note && <> · {f.note}</>}
                  <small>{f.actor_label} · <Age at={f.created_at} /></small>
                </li>
              ))}
            </ul>
          )}
          {supplies && (
            <p className="cc-supplies"><Package size={13} aria-hidden="true" /><span><strong>Remaining on {order.unit_name}:</strong>{' '}
              {Object.entries(supplies.items).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · ') || 'nothing reported'}
              <small> (v{supplies.version}, <Age at={supplies.updatedAt} />)</small></span></p>
          )}
        </section>
      )}

      {incident.pendingDecisions.length > 0 && (
        <section className="cc-drawer-section">
          <h3>Waiting for your decision</h3>
          <div className="cc-decisions">{incident.pendingDecisions.map((a) => <DecisionCard key={a.id} action={a} />)}</div>
        </section>
      )}
      {incident.pendingDecisions.length === 0 && incident.actions.some((a) => a.action_type === 'raksha.dispatch_unit' && a.status !== 'executed') && (
        <section className="cc-drawer-section">
          {incident.actions.filter((a) => a.action_type === 'raksha.dispatch_unit').slice(0, 1).map((a) => {
            const range = dispatchRange(a)
            return range ? <RangeBadge key={a.id} range={range} /> : null
          })}
        </section>
      )}

      {incident.messages.length > 0 && (
        <section className="cc-drawer-section">
          <h3>Citizen messages <span className="cc-honest">in-app only</span></h3>
          <p className="cc-note"><MessageSquareDashed size={13} aria-hidden="true" /> Approved SANDESH updates appear in the citizen's in-app notifications. Nothing is sent by SMS or email; call the reporter if they need to know now.</p>
          <ul className="cc-messages">
            {incident.messages.slice(0, 3).map((m) => <li key={m.id}><p>{m.body}</p><small><Age at={m.published_at} /> · {messageDelivery(m, snapshot.notified).label}</small></li>)}
          </ul>
        </section>
      )}

      <section className="cc-drawer-section">
        <details className="cc-audit" open>
          <summary><History size={14} aria-hidden="true" /> Audit and correlation <span>{timeline.length} recent entries</span></summary>
          {chains.length > 0 && (
            <div className="cc-chains">
              {chains.map((c) => (
                <div key={c.id} className="cc-chain">
                  <p className="cc-chain-id" title={c.id}>Chain {c.id.slice(0, 8)}</p>
                  <ol>{c.steps.map((s) => <li key={s.id} data-agent={s.agent}><strong>{s.agent}</strong> {actionPhrase(s.action_type)} <span className={`cc-step is-${s.status}`}>{s.status.replace(/_/g, ' ')}</span> <Age at={s.created_at} /></li>)}</ol>
                </div>
              ))}
            </div>
          )}
          <ol className="cc-timeline">
            {timeline.map((e, n) => (
              <li key={`${e.at}-${n}`} className={`is-${e.tone}`}>
                <span className="cc-timeline-title">{e.title}</span>
                {e.detail && <span className="cc-timeline-detail">{e.detail}</span>}
                <small>{e.actor ? `${e.actor} · ` : ''}<Age at={e.at} /></small>
              </li>
            ))}
          </ol>
        </details>
      </section>

      <Link className="cc-open" to={`/ops/incidents/${encodeURIComponent(incident.id)}`}>Full incident record <ArrowRight size={15} aria-hidden="true" /></Link>
    </aside>
  )
}

/** Agent actions grouped by correlation id, oldest step first. */
function correlationChains(actions: ActionRow[]) {
  const byId = new Map<string, ActionRow[]>()
  for (const a of actions) {
    if (!a.correlation_id) continue
    byId.set(a.correlation_id, [...(byId.get(a.correlation_id) ?? []), a])
  }
  return [...byId].map(([id, steps]) => ({ id, steps: steps.sort((a, b) => a.created_at.localeCompare(b.created_at)) }))
    .sort((a, b) => b.steps.at(-1)!.created_at.localeCompare(a.steps.at(-1)!.created_at)).slice(0, 3)
}

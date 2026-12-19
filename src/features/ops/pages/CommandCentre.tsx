import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ArrowRight, CheckCircle2, MapPin, Radio, ShieldAlert, Users, X } from 'lucide-react'
import { useOps } from '../OpsContext'
import OrchestrationChamber from '../OrchestrationChamber'
import SituationMap from '../SituationMap'
import { actionPhrase, SEVERITY_COLOUR } from '../identity'
import {
  chamberState, compareIncidents, incidentOfReport, inScope, isPendingDecision, latestRiskByDistrict, reportSimulation,
  type ActionRow, type IncidentView,
} from '../model'
import { Age, DecisionCard, Panel, PriorityTag, SimTag, useSection } from '../ui'

/** What a rescue team is doing, in a responder's words. */
const ORDER_STAGE: Record<string, string> = {
  dispatched: 'dispatched', en_route: 'on the way', on_scene: 'on scene', operation_underway: 'operation under way',
}
const stage = (status: string) => ORDER_STAGE[status] ?? status.replace(/_/g, ' ')
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const RAIL = 392
const PREVIEW = 492
const NOT_RESPONDING = new Set(['available', 'off_duty', 'unavailable', 'maintenance'])

type Filter = 'all' | 'critical' | 'unassigned'

export default function CommandCentre() {
  const { incidents, snapshot, scope, loadedAt, errors, now } = useOps()
  const loading = loadedAt === null
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')

  const visible = incidents.filter((i) => inScope(i.simulated, scope))
  const open = visible.filter((i) => i.open).sort(compareIncidents)
  const critical = open.filter((i) => i.priority === 'critical')
  const serious = open.filter((i) => i.priority === 'critical' || i.priority === 'high')
  const unassignedSerious = serious.filter((i) => !i.activeOrder)
  const units = (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope))
  const ready = units.filter((u) => u.status === 'available')
  const responding = units.filter((u) => !NOT_RESPONDING.has(u.status))
  const incidentOf = incidentOfReport(snapshot)
  const decisions = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(a.simulated, scope))
  const decisionIncident = (a: ActionRow) => incidentOf.get(a.target_id) ?? (a.target_id.startsWith('INC-') ? a.target_id : null)
  const failed = (snapshot.tasks ?? []).filter((t) => t.status === 'dead' && inScope(!!t.simulation_run_id, scope)).length
    + (snapshot.actions ?? []).filter((a) => a.status === 'failed' && inScope(a.simulated, scope)).length
  const system = useMemo(() => chamberState(snapshot, now, scope), [snapshot, now, scope])
  const districts = [...new Set(open.map((i) => i.location?.district).filter(Boolean))] as string[]
  const where = districts.length === 1 ? `${districts[0]} district` : districts.length ? `${districts.length} districts` : 'the region'

  const listed = filter === 'critical' ? critical : filter === 'unassigned' ? open.filter((i) => !i.activeOrder) : open
  const selected = visible.find((i) => i.id === selectedId) ?? null

  return (
    <div className="ops-page cc-page">
      <section className={`cc-stage ${selected ? 'is-focused' : ''}`} aria-label="Live situation">
        <SituationMap incidents={open} units={units} selectedId={selectedId} onSelect={setSelectedId} padLeft={selected ? PREVIEW : 0} padRight={RAIL + 16} />

        <header className="cc-headline">
          <p className="cc-where"><span className="cc-live" aria-hidden="true" />Live situation · {where}</p>
          {loading ? <h1>Loading the situation…</h1> : open.length === 0 ? <h1>No open incidents</h1> : (
            <h1>
              {critical.length > 0
                ? <><em className="is-critical">{plural(critical.length, 'critical incident')}</em>{serious.length > critical.length && <> and {serious.length - critical.length} high priority</>}</>
                : serious.length > 0 ? <em className="is-high">{plural(serious.length, 'high-priority incident')}</em> : plural(open.length, 'open incident')}
            </h1>
          )}
          {!loading && (
            <p className="cc-summary">
              {plural(open.length, 'open incident')} in total. {plural(responding.length, 'rescue team')} {responding.length === 1 ? 'is' : 'are'} responding and {ready.length} {ready.length === 1 ? 'is' : 'are'} ready.
              {unassignedSerious.length > 0 && <> <strong>{unassignedSerious.length} of the most urgent {unassignedSerious.length === 1 ? 'has' : 'have'} no rescue team yet.</strong></>}
            </p>
          )}
        </header>

        <aside className="cc-rail" style={{ width: RAIL }} aria-label="Attention and incidents">
          <section className="cc-rail-section">
            <h2>Needs your attention</h2>
            {errors.actions && <p className="ops-state-error">Decisions could not be loaded: {errors.actions}</p>}
            <ul className="cc-attention">
              {decisions.slice(0, 4).map((a) => {
                const inc = decisionIncident(a)
                const incident = inc ? visible.find((i) => i.id === inc) : undefined
                return (
                  <li key={a.id}>
                    <button type="button" className="cc-attn is-decision" onClick={() => inc && setSelectedId(inc)} disabled={!inc}>
                      <ShieldAlert size={16} aria-hidden="true" />
                      <span><strong>Approve or reject: {actionPhrase(a.action_type).toLowerCase()}</strong>
                        <small>{incident?.primary?.report?.summary ?? a.target_id}{incident?.location?.locality ? ` · ${incident.location.locality}` : ''}</small></span>
                      {a.simulated && <SimTag simulated />}
                    </button>
                  </li>
                )
              })}
              {decisions.length > 4 && <li><Link className="cc-more" to="/ops/orchestrator">{decisions.length - 4} more decisions →</Link></li>}
              {unassignedSerious.slice(0, 3).map((i) => (
                <li key={i.id}>
                  <button type="button" className="cc-attn is-gap" onClick={() => setSelectedId(i.id)}>
                    <Users size={16} aria-hidden="true" />
                    <span><strong>No rescue team yet</strong><small>{i.primary?.report?.summary ?? i.id}{i.location?.locality ? ` · ${i.location.locality}` : ''}</small></span>
                    <PriorityTag priority={i.priority} />
                  </button>
                </li>
              ))}
              {unassignedSerious.length > 3 && <li><button type="button" className="cc-more" onClick={() => setFilter('unassigned')}>{unassignedSerious.length - 3} more without a team →</button></li>}
              {failed > 0 && (
                <li><Link className="cc-attn is-failed" to="/ops/orchestrator"><AlertTriangle size={16} aria-hidden="true" />
                  <span><strong>{plural(failed, 'failed operation')} requiring attention</strong><small>Open automation and approvals</small></span></Link></li>
              )}
              {!loading && decisions.length === 0 && unassignedSerious.length === 0 && failed === 0 && (
                <li className="cc-clear"><CheckCircle2 size={16} aria-hidden="true" /> Nothing is waiting for you.</li>
              )}
            </ul>
          </section>

          <section className="cc-rail-section cc-rail-incidents">
            <div className="cc-rail-head">
              <h2>Incidents <span>{open.length}</span></h2>
              <div className="cc-chips" role="group" aria-label="Filter incidents">
                {([['all', 'All'], ['critical', 'Critical'], ['unassigned', 'No team']] as const).map(([v, l]) => (
                  <button key={v} type="button" aria-pressed={filter === v} className={filter === v ? 'is-on' : ''} onClick={() => setFilter(v)}>{l}</button>
                ))}
              </div>
            </div>
            {errors.incidents && <p className="ops-state-error">Incidents could not be loaded: {errors.incidents}</p>}
            <ul className="cc-incidents">
              {listed.slice(0, 40).map((i) => (
                <li key={i.id}>
                  <button type="button" className={`cc-inc ${i.id === selectedId ? 'is-selected' : ''}`} onClick={() => setSelectedId(i.id)}
                    style={{ ['--sev' as string]: SEVERITY_COLOUR[i.priority ?? ''] ?? '#7b8a82' }}>
                    <span className="cc-inc-bar" aria-hidden="true" />
                    <span className="cc-inc-body">
                      <strong>{i.primary?.report?.summary ?? i.id}</strong>
                      <small>{i.location?.locality ?? 'Unknown place'} · <Age at={i.lastActivityAt} />{i.members.length > 1 ? ` · ${i.members.length} reports` : ''}</small>
                      <small className={i.activeOrder ? 'is-covered' : 'is-uncovered'}>
                        {i.activeOrder ? `${i.activeOrder.unit_name} ${stage(i.activeOrder.status)}` : 'No team assigned'}
                      </small>
                    </span>
                    {i.simulated && <SimTag simulated />}
                  </button>
                </li>
              ))}
              {listed.length > 40 && <li><Link className="cc-more" to="/ops/niriksha">{listed.length - 40} more incidents →</Link></li>}
              {!loading && listed.length === 0 && <li className="cc-clear">No incidents match this filter.</li>}
            </ul>
          </section>
        </aside>

        {selected && <IncidentPreview incident={selected} decisions={decisions.filter((a) => decisionIncident(a) === selected.id)} onClose={() => setSelectedId(null)} />}

        <a className={`cc-system ${system.workerRunning ? 'is-on' : 'is-off'}`} href="#response-system">
          <Radio size={14} aria-hidden="true" />
          <strong>{system.workerRunning ? 'Automation connected' : 'Automation not connected'}</strong>
          <span>{system.workerRunning ? 'reports are being processed' : 'nothing is processed automatically'}{system.totals.gates ? ` · ${plural(system.totals.gates, 'decision')} held for people` : ''}</span>
        </a>

        <div className="cc-legend" aria-label="Map legend">
          {([['critical', 'Critical'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']] as const).map(([p, label]) => <span key={p}><i style={{ background: SEVERITY_COLOUR[p] }} />{label}</span>)}
          <span><i className="cc-key-team" />Rescue team</span>
          <span><i className="cc-key-route" />Team assigned to incident</span>
        </div>
      </section>

      <section id="response-system" className="cc-section">
        <header className="cc-section-head">
          <p className="ops-eyebrow">How ABHEDYA is responding</p>
          <h2>Four parts working together, coordinated by the orchestrator</h2>
          <p>Reports are understood, assessed, matched with rescue teams and turned into alerts. Anything consequential waits for a person. Select any part to see what it is doing.</p>
        </header>
        <OrchestrationChamber />
      </section>

      <Context />
    </div>
  )
}

/** The selected incident, without leaving the map. */
function IncidentPreview({ incident, decisions, onClose }: { incident: IncidentView; decisions: ActionRow[]; onClose: () => void }) {
  const report = incident.primary?.report
  const impacts = incident.members.map((m) => m.report?.reportedImpacts).filter(Boolean)
  const total = (k: 'peopleAffected' | 'peopleTrapped') => impacts.reduce((n, x) => n + (x?.[k] ?? 0), 0)
  const order = incident.activeOrder
  const lastLog = order?.field_logs?.length ? order.field_logs[order.field_logs.length - 1] : null
  const ref = useRef<HTMLElement>(null)
  // On narrow screens the panel sits below the map: bring it into view.
  useEffect(() => {
    if (!window.matchMedia('(max-width: 1100px)').matches) return
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ref.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' })
  }, [incident.id])
  return (
    <article ref={ref} className="cc-preview" aria-label={`Incident ${incident.id}`} key={incident.id} style={{ ['--sev' as string]: SEVERITY_COLOUR[incident.priority ?? ''] ?? '#7b8a82' }}>
      <button type="button" className="cc-preview-close" onClick={onClose} aria-label="Close"><X size={16} /></button>
      <p className="cc-preview-meta"><PriorityTag priority={incident.priority} /><MapPin size={13} aria-hidden="true" />{incident.location?.locality ?? 'Unknown'}{incident.location?.district ? `, ${incident.location.district}` : ''} · <Age at={incident.row.created_at} />{incident.simulated && <SimTag simulated />}</p>
      <h3>{report?.summary ?? incident.id}</h3>
      <dl className="cc-preview-facts">
        <div><dt>Reports</dt><dd>{incident.members.length}</dd></div>
        <div><dt>People affected</dt><dd>{impacts.length ? total('peopleAffected') : '—'}</dd></div>
        <div><dt>Trapped</dt><dd className={total('peopleTrapped') ? 'is-bad' : ''}>{impacts.length ? total('peopleTrapped') : '—'}</dd></div>
      </dl>
      <p className={`cc-response ${order ? 'is-covered' : 'is-uncovered'}`}>
        <Users size={15} aria-hidden="true" />
        {order ? <span><strong>{order.unit_name}</strong> is {stage(order.status)}{lastLog ? <> — “{lastLog.text}”</> : null}</span>
          : <span><strong>No rescue team assigned.</strong> {report?.verificationStatus === 'verified' ? 'The report is verified and ready for dispatch.' : 'The report still needs verification before dispatch.'}</span>}
      </p>
      {decisions.length > 0 && <div className="cc-preview-decisions">{decisions.map((a) => <DecisionCard key={a.id} action={a} />)}</div>}
      <Link className="cc-open" to={`/ops/incidents/${encodeURIComponent(incident.id)}`}>Open incident <ArrowRight size={15} aria-hidden="true" /></Link>
    </article>
  )
}

/** Supporting context below the fold: newest reports, conditions and teams. */
function Context() {
  const { snapshot, scope, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const sim = reportSimulation(snapshot)
  const incidentOf = incidentOfReport(snapshot)
  const incoming = (snapshot.reports ?? []).filter((r) => inScope(sim.get(r.id) ?? false, scope)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6)
  const risks = useSection('risks')
  const districtRisk = latestRiskByDistrict((risks.data ?? []).filter((r) => inScope(!!r.simulation_run_id, scope))).slice(0, 6)
  const units = (snapshot.units ?? []).filter((u) => inScope(!!u.simulation_run_id, scope))
  const agencies = [...units.reduce((m, u) => {
    const a = m.get(u.agency) ?? { ready: 0, busy: 0 }
    if (u.status === 'available') a.ready++
    else a.busy++
    return m.set(u.agency, a)
  }, new Map<string, { ready: number; busy: number }>())].sort((a, b) => a[0].localeCompare(b[0]))

  return (
    <div className="ops-grid ops-grid-3">
      <Panel agent="NIRIKSHA" title="Latest reports" subtitle="As they arrive from citizens" loading={loading} error={errors.reports ?? null} empty={incoming.length === 0} emptyText="No reports yet." actions={<Link className="ops-link" to="/ops/niriksha">All reports →</Link>}>
        <ul className="ops-list">
          {incoming.map((r) => {
            const inc = incidentOf.get(r.id)
            return (
              <li key={r.id}>
                <p>{r.summary}</p>
                <p className="ops-muted">{r.location?.locality ?? 'Unknown place'} · <Age at={r.createdAt} /> · {r.verificationStatus === 'verified' ? 'verified' : 'not yet verified'}{inc ? <> · <Link className="ops-link" to={`/ops/incidents/${encodeURIComponent(inc)}`}>{inc}</Link></> : null}{sim.get(r.id) ? ' · simulated' : ''}</p>
              </li>
            )
          })}
        </ul>
      </Panel>
      <Panel agent="NIRIKSHA" title="Conditions by district" subtitle="Latest weather and flood risk" loading={risks.loading} error={risks.error} empty={districtRisk.length === 0} emptyText="No conditions have been recorded.">
        <ul className="cc-risk">
          {districtRisk.map((r) => (
            <li key={r.id} className={`is-${r.level}`}>
              <span>{r.district}</span>
              <span className="cc-risk-bar" aria-hidden="true"><i style={{ width: `${Math.max(4, Math.min(100, r.score))}%` }} /></span>
              <span className="cc-risk-level">{r.level}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel agent="RAKSHA" title="Rescue teams" subtitle="Ready and responding, by agency" loading={loading} error={errors.units ?? null} empty={units.length === 0} emptyText="No rescue teams registered." actions={<Link className="ops-link" to="/ops/raksha">All teams →</Link>}>
        <ul className="cc-teams">
          {agencies.map(([agency, c]) => (
            <li key={agency}>
              <span>{agency}</span>
              <span className="cc-teams-bar" role="img" aria-label={`${c.ready} ready, ${c.busy} responding`}>
                {Array.from({ length: c.busy }, (_, i) => <i key={`b${i}`} className="is-busy" />)}
                {Array.from({ length: c.ready }, (_, i) => <i key={`r${i}`} className="is-ready" />)}
              </span>
              <span className="ops-muted">{c.ready} ready</span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  )
}

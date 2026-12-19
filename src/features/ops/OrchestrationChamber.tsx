import { useMemo, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { useOps } from './OpsContext'
import { actionPhrase, AGENT_IDENTITY } from './identity'
import { chamberState, type ChamberAgent, type ChamberState, type ChamberTraffic } from './model'
import { ActionStatusTag, Age, SimTag } from './ui'
import SpotlightCard from './vendor/react-bits/SpotlightCard'

// Geometry in SVG user units. The stage keeps the same 2:1 aspect ratio, so the
// HTML pods (positioned in %) stay aligned with the SVG pathways at any width.
const W = 1200
const H = 600
const CORE = { x: 600, y: 268, r: 66 }
const FLOOR_Y = 330
const POD = { halfW: 126 }
const NODE: Record<string, { x: number; y: number }> = {
  NIRIKSHA: { x: 180, y: 150 },
  TATPAR: { x: 1020, y: 150 },
  RAKSHA: { x: 1020, y: 430 },
  SANDESH: { x: 180, y: 430 },
}

type Selection = { kind: 'core' } | { kind: 'agent'; agent: string } | { kind: 'link'; agent: string }
interface Curve { d: string; at: (t: number) => { x: number; y: number } }

/** A cubic curve from the core's rim to the inner edge of an agent pod. */
function curveTo(agent: string): Curve {
  const n = NODE[agent]
  const dx = n.x - CORE.x
  const dy = n.y - CORE.y
  const len = Math.hypot(dx, dy)
  const p0 = { x: CORE.x + (dx / len) * (CORE.r + 10), y: CORE.y + (dy / len) * (CORE.r + 10) }
  const p3 = { x: n.x + (dx < 0 ? POD.halfW : -POD.halfW), y: n.y }
  const p1 = { x: p0.x + (dx / len) * 110, y: p0.y + (dy / len) * 70 }
  const p2 = { x: p3.x + (dx < 0 ? 120 : -120), y: p3.y }
  const at = (t: number) => {
    const u = 1 - t
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    }
  }
  return { d: `M${p0.x},${p0.y} C${p1.x},${p1.y} ${p2.x},${p2.y} ${p3.x},${p3.y}`, at }
}
const CURVES = Object.fromEntries(Object.keys(NODE).map((a) => [a, curveTo(a)])) as Record<string, Curve>

function subscribeMotion(cb: () => void) {
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
  mq.addEventListener('change', cb)
  return () => mq.removeEventListener('change', cb)
}
const useReducedMotion = () => useSyncExternalStore(subscribeMotion, () => window.matchMedia('(prefers-reduced-motion: reduce)').matches, () => false)

const onActivate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
}

/** How brightly an agent's pool of light sits on the floor: it reflects state, never decoration. */
const POOL: Record<string, number> = { working: 0.55, queued: 0.32, idle: 0.22, attention: 0.3, offline: 0.08, disabled: 0.04 }

export default function OrchestrationChamber() {
  const { snapshot, now, scope, loadedAt } = useOps()
  const reduced = useReducedMotion()
  const [selected, setSelected] = useState<Selection>({ kind: 'core' })
  const state = useMemo(() => chamberState(snapshot, now, scope), [snapshot, now, scope])
  const loading = loadedAt === null
  const live = state.workerRunning

  return (
    <SpotlightCard className="ops-chamber-shell" spotlightColor="rgba(231, 212, 162, 1)" intensity={0.05} borderGlow={0.35} spotlightSize={460} softness={0.9}
      style={{ ['--spotlight-card-surface' as string]: '#070b0a', ['--spotlight-card-border' as string]: 'rgba(255, 255, 255, 0.07)' } as CSSProperties}>
      <section className={`ops-chamber ${live ? 'is-live' : 'is-offline'}`} aria-label="Orchestration chamber">
        <div className="ops-chamber-stage">
          <div className="ops-chamber-glass" aria-hidden="true" />
          <svg className="ops-chamber-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" role="presentation">
            <defs>
              <radialGradient id="ch-sphere" cx="38%" cy="30%" r="75%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
                <stop offset="35%" stopColor="#c9d8cf" stopOpacity="0.07" />
                <stop offset="100%" stopColor="#0b1210" stopOpacity="0.55" />
              </radialGradient>
              <radialGradient id="ch-heart" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#fff6dc" stopOpacity={live ? 1 : 0.55} />
                <stop offset="40%" stopColor="#e7d4a2" stopOpacity={live ? 0.75 : 0.25} />
                <stop offset="100%" stopColor="#e7d4a2" stopOpacity="0" />
              </radialGradient>
              <radialGradient id="ch-halo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#e7d4a2" stopOpacity={live ? 0.22 : 0.07} />
                <stop offset="100%" stopColor="#e7d4a2" stopOpacity="0" />
              </radialGradient>
              <radialGradient id="ch-floor" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#9fe3c0" stopOpacity="0.07" />
                <stop offset="100%" stopColor="#9fe3c0" stopOpacity="0" />
              </radialGradient>
              {state.agents.map((a) => (
                <radialGradient key={a.agent} id={`ch-pool-${a.agent}`} cx="50%" cy="50%" r="50%">
                  <stop offset="0%" style={{ stopColor: `var(--a-${a.agent.toLowerCase()})`, stopOpacity: 1 }} />
                  <stop offset="100%" style={{ stopColor: `var(--a-${a.agent.toLowerCase()})`, stopOpacity: 0 }} />
                </radialGradient>
              ))}
              {state.agents.map((a) => (
                <linearGradient key={a.agent} id={`ch-tube-${a.agent}`} gradientUnits="userSpaceOnUse" x1={CORE.x} y1={CORE.y} x2={NODE[a.agent].x} y2={NODE[a.agent].y}>
                  <stop offset="0%" stopColor="#e7d4a2" />
                  <stop offset="100%" style={{ stopColor: `var(--a-${a.agent.toLowerCase()})` }} />
                </linearGradient>
              ))}
              <filter id="ch-soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3" /></filter>
            </defs>

            {/* Decorative: the platform the system stands on. */}
            <g className="ops-chamber-floor" aria-hidden="true">
              <ellipse cx={CORE.x} cy={FLOOR_Y + 40} rx="560" ry="150" fill="url(#ch-floor)" />
              <ellipse className="ops-chamber-floor-ring" cx={CORE.x} cy={FLOOR_Y + 40} rx="540" ry="146" />
              <ellipse className="ops-chamber-floor-ring" cx={CORE.x} cy={FLOOR_Y + 40} rx="380" ry="102" />
              <ellipse className="ops-chamber-floor-ring is-inner" cx={CORE.x} cy={FLOOR_Y + 40} rx="200" ry="52" />
              {[-60, -25, 25, 60, 120, 155, 205, 240].map((deg) => {
                const r = (deg * Math.PI) / 180
                return <line key={deg} className="ops-chamber-floor-spoke" x1={CORE.x + Math.cos(r) * 200} y1={FLOOR_Y + 40 + Math.sin(r) * 52} x2={CORE.x + Math.cos(r) * 540} y2={FLOOR_Y + 40 + Math.sin(r) * 146} />
              })}
              {state.agents.map((a) => (
                <ellipse key={a.agent} className="ops-chamber-pool" cx={NODE[a.agent].x} cy={NODE[a.agent].y + 78} rx="150" ry="24" fill={`url(#ch-pool-${a.agent})`} opacity={POOL[a.state] ?? 0.1} />
              ))}
            </g>

            {state.agents.map((a) => (
              <Connection key={a.agent} agent={a} reduced={reduced} selected={selected.kind === 'link' && selected.agent === a.agent}
                onSelect={() => setSelected({ kind: 'link', agent: a.agent })} />
            ))}

            <g className="ops-chamber-core" role="button" tabIndex={0} aria-label={`Orchestrator: ${live ? 'connected' : 'not connected'}. Show details.`}
              onClick={() => setSelected({ kind: 'core' })} onKeyDown={onActivate(() => setSelected({ kind: 'core' }))}>
              <circle className="ops-chamber-core-hit" cx={CORE.x} cy={CORE.y + 30} r={CORE.r + 50} />
              <ellipse cx={CORE.x} cy={FLOOR_Y + 40} rx="120" ry="22" fill="url(#ch-halo)" />
              <circle cx={CORE.x} cy={CORE.y} r={CORE.r * 2.4} fill="url(#ch-halo)" />
              <ellipse className="ops-chamber-orbit" cx={CORE.x} cy={CORE.y} rx={CORE.r + 40} ry="22" />
              <g className="ops-chamber-breath">
                <circle cx={CORE.x} cy={CORE.y} r={CORE.r} fill="url(#ch-sphere)" />
                <circle cx={CORE.x} cy={CORE.y} r={CORE.r * 0.5} fill="url(#ch-heart)" />
                <circle className="ops-chamber-core-rim" cx={CORE.x} cy={CORE.y} r={CORE.r} />
                <ellipse className="ops-chamber-glint" cx={CORE.x - 22} cy={CORE.y - 38} rx="24" ry="9" transform={`rotate(-24 ${CORE.x - 22} ${CORE.y - 38})`} />
              </g>
              {selected.kind === 'core' && <circle className="ops-chamber-selected" cx={CORE.x} cy={CORE.y} r={CORE.r + 12} />}
              <text x={CORE.x} y={CORE.y + CORE.r + 44} className="ops-chamber-core-title">ORCHESTRATOR</text>
              <text x={CORE.x} y={CORE.y + CORE.r + 64} className="ops-chamber-core-sub">{loading ? 'Loading…' : live ? 'Connected' : 'Not connected'}</text>
              {state.totals.gates > 0 && <text x={CORE.x} y={CORE.y + CORE.r + 84} className="ops-chamber-core-gate">{state.totals.gates} held for a person</text>}
            </g>
          </svg>

          {state.agents.map((a) => (
            <AgentPod key={a.agent} agent={a} now={now} selected={selected.kind === 'agent' && selected.agent === a.agent}
              onSelect={() => setSelected({ kind: 'agent', agent: a.agent })} />
          ))}

          <p className="ops-chamber-legend">
            <span><i className="ops-chamber-key ops-chamber-key-flow" /> moving light: work done in the last {state.windowMinutes} minutes</span>
            <span><i className="ops-chamber-key ops-chamber-key-gate" /> paused: waiting for a person to approve</span>
            <span><i className="ops-chamber-key ops-chamber-key-sim" /> simulated</span>
          </p>
        </div>

        <ChamberDetail state={state} selected={selected} onSelect={setSelected} loading={loading} />
      </section>
    </SpotlightCard>
  )
}

function Connection({ agent: a, reduced, selected, onSelect }: { agent: ChamberAgent; reduced: boolean; selected: boolean; onSelect: () => void }) {
  const curve = CURVES[a.agent]
  const gate = curve.at(0.5)
  const active = a.traffic.length > 0
  // One light per recorded item, at most three per direction. Proposals still
  // awaiting a person do not travel: they are drawn held at the gate.
  const inbound = a.traffic.filter((t) => t.direction === 'in').slice(0, 3)
  const outbound = a.traffic.filter((t) => t.direction === 'out' && !(a.gates.length && t.status !== 'executed')).slice(0, 3)
  return (
    <g data-agent={a.agent} className={`ops-chamber-link ${active ? 'is-active' : ''} ${a.gates.length ? 'is-gated' : ''} ${selected ? 'is-selected' : ''}`}
      role="button" tabIndex={0}
      aria-label={`Pathway between the orchestrator and ${a.agent}: ${a.traffic.length} recorded in the last window${a.gates.length ? `, ${a.gates.length} held for approval` : ''}. Show what travelled.`}
      onClick={onSelect} onKeyDown={onActivate(onSelect)}>
      <path d={curve.d} className="ops-chamber-path-hit" />
      <path d={curve.d} className="ops-chamber-path-glass" />
      <path d={curve.d} className="ops-chamber-path-sheen" />
      <path d={curve.d} className="ops-chamber-path-core" stroke={`url(#ch-tube-${a.agent})`} />
      {[...inbound.map((t) => ({ t, out: false })), ...outbound.map((t) => ({ t, out: true }))].map(({ t, out }, i, all) => (
        <path key={i} d={curve.d} pathLength={1000} className={`ops-chamber-comet ${out ? 'is-out' : ''} ${t.simulated ? 'is-sim' : ''}`}
          style={reduced ? undefined : { animationDelay: `${(-i * 3.4) / Math.max(all.length, 1)}s` }} />
      ))}
      {a.gates.length > 0 && (
        <>
          <path d={curve.d} pathLength={1000} className="ops-chamber-held" strokeDasharray="36 2000" strokeDashoffset={-536} />
          <g className="ops-chamber-gate" transform={`translate(${gate.x} ${gate.y})`}>
            <circle r="18" className="ops-chamber-gate-halo" filter="url(#ch-soft)" />
            <rect x="-12" y="-12" width="24" height="24" rx="7" className="ops-chamber-gate-box" />
            <rect x="-5" y="-6" width="3" height="12" rx="1" className="ops-chamber-gate-bar" />
            <rect x="2" y="-6" width="3" height="12" rx="1" className="ops-chamber-gate-bar" />
            {a.gates.length > 1 && <text y="-20" className="ops-chamber-gate-count">{a.gates.length}</text>}
          </g>
        </>
      )}
    </g>
  )
}

function AgentPod({ agent: a, now, selected, onSelect }: { agent: ChamberAgent; now: number; selected: boolean; onSelect: () => void }) {
  const n = NODE[a.agent]
  const { icon: Icon, role } = AGENT_IDENTITY[a.agent]
  const latest = a.traffic[0]
  const justNow = latest ? now - Date.parse(latest.at) < 60_000 : false
  return (
    <button type="button" data-agent={a.agent} onClick={onSelect} aria-pressed={selected}
      className={`ops-chamber-node is-${a.state} ${justNow ? 'is-pulse' : ''} ${selected ? 'is-selected' : ''}`}
      style={{ left: `${(n.x / W) * 100}%`, top: `${(n.y / H) * 100}%` }}>
      <span className="ops-chamber-node-head">
        <span className="ops-chamber-node-name"><Icon size={15} aria-hidden="true" /><strong>{a.agent}</strong></span>
      </span>
      <span className="ops-chamber-state"><i aria-hidden="true" />{a.stateLabel}</span>
      <span className="ops-chamber-node-role">{role}</span>
      <span className="ops-chamber-node-task">{a.currentTask ?? (a.state === 'idle' ? 'Nothing to do right now' : a.state === 'disabled' ? 'Not accepting work' : 'Nothing waiting')}</span>
      <span className="ops-chamber-node-counts">
        {a.running > 0 && <span title={`${a.running} running task(s)`}>{a.running} in progress</span>}
        {a.pending > 0 && <span title={`${a.pending} queued task(s)`}>{a.pending} waiting</span>}
        {a.dead > 0 && <span className="is-bad" title={`${a.dead} dead task(s): retries exhausted`}>{a.dead} failed</span>}
        {a.gates.length > 0 && <span className="is-gate" title="Proposals held at the approval gate">{a.gates.length} need approval</span>}
        {a.running + a.pending + a.dead + a.gates.length === 0 && <span>All clear</span>}
      </span>
    </button>
  )
}

function ChamberDetail({ state, selected, onSelect, loading }: { state: ChamberState; selected: Selection; onSelect: (s: Selection) => void; loading: boolean }) {
  if (loading) return <aside className="ops-chamber-detail"><p className="ops-muted">Loading the orchestration state…</p></aside>
  if (selected.kind === 'core') {
    const beat = state.agents.map((a) => a.lastHeartbeatAt).filter(Boolean).sort().at(-1) ?? null
    return (
      <aside className="ops-chamber-detail" aria-live="polite" data-agent="ORCHESTRATOR" key="core">
        <div>
          <p className="ops-eyebrow">Orchestrator · system connection</p>
          <h2>{state.workerRunning ? 'Connected and coordinating' : 'Automation is not connected'}</h2>
          <p>
            {state.workerRunning
              ? 'New reports and changes are passed to the right part automatically. Anything consequential, such as sending a team, waits here for a person to approve.'
              : 'Nothing is being processed automatically right now. Work that arrives waits until the system reconnects; responders can still act directly on every incident.'}
            {' '}Last contact <Age at={beat} />.
          </p>
          <Link className="ops-link" to="/ops/orchestrator">Automation and approvals →</Link>
        </div>
        <dl className="ops-chamber-facts">
          <div title="Autonomy cap"><dt>Automation rules</dt><dd>{state.cap ?? '—'}</dd></div>
          <div title="Queued tasks"><dt>Waiting for action</dt><dd>{state.totals.pending}</dd></div>
          <div title="Running tasks"><dt>In progress</dt><dd>{state.totals.running}</dd></div>
          <div title="Dead tasks"><dt>Failed, needs attention</dt><dd className={state.totals.dead ? 'is-bad' : ''}>{state.totals.dead}</dd></div>
          <div title="Pending decisions"><dt>Waiting for approval</dt><dd className={state.totals.gates ? 'is-gate' : ''}>{state.totals.gates}</dd></div>
        </dl>
        <div>
          <h3 className="ops-h3">Latest activity</h3>
          {state.latestChain ? (
            <>
              <p className="ops-muted" title={`Correlation ${state.latestChain.correlationId}`}>The most recent sequence of steps, in order {state.latestChain.simulated && <SimTag simulated />}</p>
              <ol className="ops-chamber-chain">
                {state.latestChain.steps.map((s, i) => (
                  <li key={i} data-agent={s.agent} className={s.pendingGate ? 'is-gate' : ''}>
                    <button type="button" className="ops-link" onClick={() => onSelect({ kind: 'agent', agent: s.agent })}>{s.agent}</button>
                    <span title={s.label}>{s.label.includes('.') ? actionPhrase(s.label) : s.label}</span>
                    <ActionStatusTag status={s.status} />
                    <span className="ops-muted"><Age at={s.at} /></span>
                  </li>
                ))}
              </ol>
            </>
          ) : <p className="ops-muted">Nothing has happened yet.</p>}
        </div>
      </aside>
    )
  }
  const a = state.agents.find((x) => x.agent === selected.agent)
  if (!a) return null
  const { page, role } = AGENT_IDENTITY[a.agent]
  if (selected.kind === 'link') {
    return (
      <aside className="ops-chamber-detail" aria-live="polite" data-agent={a.agent} key={`link-${a.agent}`}>
        <div>
          <p className="ops-eyebrow">Pathway</p>
          <h2>Orchestrator ⇄ {a.agent}</h2>
          <p>Events routed to {a.agent} as tasks, and actions {a.agent} proposed, recorded in the last {state.windowMinutes} minutes.</p>
          <button type="button" className="ops-link" onClick={() => onSelect({ kind: 'agent', agent: a.agent })}>{a.agent} details →</button>
        </div>
        <div>{a.gates.length > 0 ? <GateList agent={a} /> : <><h3 className="ops-h3">Approval gate</h3><p className="ops-muted">Nothing is held on this pathway.</p></>}</div>
        <div>
          <h3 className="ops-h3">What travelled</h3>
          <TrafficList traffic={a.traffic} empty={`Nothing travelled on this pathway in the last ${state.windowMinutes} minutes.`} />
        </div>
      </aside>
    )
  }
  return (
    <aside className="ops-chamber-detail" aria-live="polite" data-agent={a.agent} key={`agent-${a.agent}`}>
      <div>
        <p className="ops-eyebrow">{a.agent}{a.nativeName && ` · ${a.nativeName}`}</p>
        <h2>{a.stateLabel}</h2>
        <p>{role}. Heartbeat <Age at={a.lastHeartbeatAt} />.</p>
        <p>{a.currentTask ?? 'No task in progress.'}</p>
        <Link className="ops-link" to={page}>Open {a.agent} →</Link>
      </div>
      <div>
        <dl className="ops-chamber-facts">
          <div title="Queued tasks"><dt>Waiting</dt><dd>{a.pending}</dd></div>
          <div title="Running tasks"><dt>In progress</dt><dd>{a.running}</dd></div>
          <div title="Dead tasks"><dt>Failed tasks</dt><dd className={a.dead ? 'is-bad' : ''}>{a.dead}</dd></div>
          <div title="Failed actions"><dt>Failed operations</dt><dd className={a.failedActions ? 'is-bad' : ''}>{a.failedActions}</dd></div>
        </dl>
        {a.gates.length > 0 && <GateList agent={a} />}
      </div>
      <div>
        <h3 className="ops-h3">Recent activity</h3>
        <TrafficList traffic={a.traffic.slice(0, 6)} empty={`No recorded activity in the last ${state.windowMinutes} minutes.`} />
      </div>
    </aside>
  )
}

function GateList({ agent: a }: { agent: ChamberAgent }) {
  return (
    <>
      <h3 className="ops-h3">Waiting for a person to approve</h3>
      <ul className="ops-list ops-list-compact">
        {a.gates.slice(0, 5).map((g) => (
          <li key={g.id} className="ops-row">
            <code>{g.action_type}</code> <span className="ops-muted">→ {g.target_id}</span> <ActionStatusTag status={g.status} /> {g.simulated && <SimTag simulated />}
          </li>
        ))}
      </ul>
      <Link className="ops-link" to="/ops/orchestrator">Review decisions →</Link>
    </>
  )
}

function TrafficList({ traffic, empty }: { traffic: ChamberTraffic[]; empty: string }) {
  if (traffic.length === 0) return <p className="ops-muted">{empty}</p>
  return (
    <ul className="ops-list ops-list-compact">
      {traffic.slice(0, 8).map((t, i) => (
        <li key={i}>
          <div className="ops-row">
            <span className="ops-tag">{t.direction === 'in' ? 'work' : 'proposal'}</span>
            <span className="ops-clip">{t.label}</span>
            {t.simulated && <SimTag simulated />}
          </div>
          <p className="ops-muted">{t.direction === 'in' ? `Task ${t.status} · ${t.detail}` : t.detail} · <Age at={t.at} /></p>
        </li>
      ))}
    </ul>
  )
}

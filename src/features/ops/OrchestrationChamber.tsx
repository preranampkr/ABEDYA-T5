import { useMemo, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { useOps } from './OpsContext'
import { chamberState, type ChamberAgent, type ChamberState, type ChamberTraffic } from './model'
import { ActionStatusTag, Age, SimTag } from './ui'

// Geometry of the chamber, in SVG user units. Agents sit clockwise in pipeline order.
const W = 1000
const H = 540
const CORE = { x: 500, y: 270, r: 74 }
const NODE: Record<string, { x: number; y: number; accent: string; role: string }> = {
  NIRIKSHA: { x: 175, y: 100, accent: '#7bd0ff', role: 'Observes and consolidates reports' },
  TATPAR: { x: 825, y: 100, accent: '#c4b5fd', role: 'Assesses and prioritises' },
  RAKSHA: { x: 825, y: 440, accent: '#6ee7b7', role: 'Plans and tracks dispatch' },
  SANDESH: { x: 175, y: 440, accent: '#f9a8d4', role: 'Composes messages' },
}
const NODE_HALF_W = 118

type Selection = { kind: 'core' } | { kind: 'agent'; agent: string } | { kind: 'link'; agent: string }

interface Curve { d: string; at: (t: number) => { x: number; y: number } }

/** A cubic curve from the core's rim to the inner edge of an agent node. */
function curveTo(agent: string): Curve {
  const n = NODE[agent]
  const dx = n.x - CORE.x
  const dy = n.y - CORE.y
  const len = Math.hypot(dx, dy)
  const p0 = { x: CORE.x + (dx / len) * (CORE.r + 6), y: CORE.y + (dy / len) * (CORE.r + 6) }
  const p3 = { x: n.x + (dx < 0 ? NODE_HALF_W : -NODE_HALF_W), y: n.y }
  const p1 = { x: p0.x + (dx / len) * 90, y: p0.y + (dy / len) * 90 }
  const p2 = { x: (p0.x + p3.x) / 2, y: p3.y }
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
function useReducedMotion() {
  return useSyncExternalStore(subscribeMotion, () => window.matchMedia('(prefers-reduced-motion: reduce)').matches, () => false)
}

const onActivate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
}

export default function OrchestrationChamber() {
  const { snapshot, now, scope, loadedAt } = useOps()
  const reduced = useReducedMotion()
  const [selected, setSelected] = useState<Selection>({ kind: 'core' })
  const state = useMemo(() => chamberState(snapshot, now, scope), [snapshot, now, scope])
  const loading = loadedAt === null
  const live = state.workerRunning

  return (
    <section className={`ops-chamber ${live ? 'is-live' : 'is-offline'}`} aria-label="Orchestration chamber">
      <div className="ops-chamber-stage">
        <div className="ops-chamber-glass" aria-hidden="true" />
        <svg className="ops-chamber-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" role="presentation">
          <defs>
            <radialGradient id="chamber-core" cx="50%" cy="42%" r="60%">
              <stop offset="0%" stopColor="#e9fff4" stopOpacity={live ? 0.95 : 0.35} />
              <stop offset="45%" stopColor="#8ee6b9" stopOpacity={live ? 0.55 : 0.18} />
              <stop offset="100%" stopColor="#173d2c" stopOpacity="0.05" />
            </radialGradient>
            <radialGradient id="chamber-halo" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#8ee6b9" stopOpacity={live ? 0.28 : 0.08} />
              <stop offset="100%" stopColor="#8ee6b9" stopOpacity="0" />
            </radialGradient>
            <filter id="chamber-soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3" /></filter>
          </defs>

          {/* Decorative: the chamber floor and rings. */}
          <ellipse className="ops-chamber-floor" cx={CORE.x} cy={CORE.y + 150} rx="360" ry="46" />
          <circle cx={CORE.x} cy={CORE.y} r="190" fill="url(#chamber-halo)" />
          <circle className="ops-chamber-ring ops-chamber-ring-outer" cx={CORE.x} cy={CORE.y} r="128" />
          <circle className="ops-chamber-ring" cx={CORE.x} cy={CORE.y} r="104" />

          {state.agents.map((a) => (
            <Connection key={a.agent} agent={a} reduced={reduced} selected={selected.kind === 'link' && selected.agent === a.agent}
              onSelect={() => setSelected({ kind: 'link', agent: a.agent })} />
          ))}

          <g className="ops-chamber-core" role="button" tabIndex={0} aria-label={`Orchestrator: ${live ? 'worker running' : 'worker not running'}. Open orchestration details.`}
            onClick={() => setSelected({ kind: 'core' })} onKeyDown={onActivate(() => setSelected({ kind: 'core' }))}>
            <circle className="ops-chamber-core-hit" cx={CORE.x} cy={CORE.y} r={CORE.r + 14} />
            <g className="ops-chamber-breath">
              <circle cx={CORE.x} cy={CORE.y} r={CORE.r} fill="url(#chamber-core)" />
              <circle className="ops-chamber-core-rim" cx={CORE.x} cy={CORE.y} r={CORE.r} />
              <ellipse cx={CORE.x - 18} cy={CORE.y - 34} rx="30" ry="11" className="ops-chamber-glint" />
            </g>
            <text x={CORE.x} y={CORE.y - 6} className="ops-chamber-core-title">ORCHESTRATOR</text>
            <text x={CORE.x} y={CORE.y + 14} className="ops-chamber-core-sub">{loading ? 'loading…' : live ? 'worker running' : 'worker not running'}</text>
            {state.totals.gates > 0 && <text x={CORE.x} y={CORE.y + 32} className="ops-chamber-core-gate">{state.totals.gates} awaiting a person</text>}
            {selected.kind === 'core' && <circle className="ops-chamber-selected" cx={CORE.x} cy={CORE.y} r={CORE.r + 10} />}
          </g>
        </svg>

        {state.agents.map((a) => (
          <AgentNode key={a.agent} agent={a} now={now} selected={selected.kind === 'agent' && selected.agent === a.agent}
            onSelect={() => setSelected({ kind: 'agent', agent: a.agent })} />
        ))}

        <p className="ops-chamber-legend">
          <span><i className="ops-chamber-key ops-chamber-key-flow" /> task or action recorded in the last {state.windowMinutes} min</span>
          <span><i className="ops-chamber-key ops-chamber-key-gate" /> held for human approval</span>
          <span><i className="ops-chamber-key ops-chamber-key-sim" /> simulated</span>
          <span className="ops-muted">Glass sheen and rings are decorative.</span>
        </p>
      </div>

      <ChamberDetail state={state} selected={selected} onSelect={setSelected} loading={loading} />
    </section>
  )
}

function Connection({ agent: a, reduced, selected, onSelect }: { agent: ChamberAgent; reduced: boolean; selected: boolean; onSelect: () => void }) {
  const curve = CURVES[a.agent]
  const accent = NODE[a.agent].accent
  const gate = curve.at(0.5)
  const active = a.traffic.length > 0
  // One light per recorded item, at most four per direction; nothing is drawn without a record.
  const lights = [
    ...a.traffic.filter((t) => t.direction === 'in').slice(0, 4),
    ...a.traffic.filter((t) => t.direction === 'out' && !(a.gates.length && t.status !== 'executed')).slice(0, 4),
  ]
  const id = `chamber-path-${a.agent}`
  return (
    <g className={`ops-chamber-link ${active ? 'is-active' : ''} ${a.gates.length ? 'is-gated' : ''} ${selected ? 'is-selected' : ''}`}
      role="button" tabIndex={0} aria-label={`Connection between the orchestrator and ${a.agent}: ${a.traffic.length} recorded in the window${a.gates.length ? `, ${a.gates.length} held for approval` : ''}. Show what travelled.`}
      onClick={onSelect} onKeyDown={onActivate(onSelect)} style={{ ['--accent' as string]: accent }}>
      <path d={curve.d} className="ops-chamber-path-hit" />
      <path id={id} d={curve.d} className="ops-chamber-path-glass" />
      <path d={curve.d} className="ops-chamber-path-core" />
      {lights.map((t, i) => {
        const outward = t.direction === 'in'
        const dur = 3.6
        if (reduced) {
          const p = curve.at(outward ? 0.3 + i * 0.08 : 0.7 - i * 0.08)
          return <circle key={i} cx={p.x} cy={p.y} r="4" className={`ops-chamber-light ${t.simulated ? 'is-sim' : ''}`} />
        }
        return (
          <circle key={i} r="4" className={`ops-chamber-light ${t.simulated ? 'is-sim' : ''}`}>
            <animateMotion dur={`${dur}s`} begin={`${(i * dur) / Math.max(lights.length, 1)}s`} repeatCount="indefinite"
              keyPoints={outward ? '0;1' : '1;0'} keyTimes="0;1" calcMode="linear">
              <mpath href={`#${id}`} />
            </animateMotion>
          </circle>
        )
      })}
      {a.gates.length > 0 && (
        <g className="ops-chamber-gate" transform={`translate(${gate.x} ${gate.y})`}>
          <circle r="17" className="ops-chamber-gate-halo" filter="url(#chamber-soft)" />
          <rect x="-11" y="-11" width="22" height="22" rx="5" className="ops-chamber-gate-box" />
          <rect x="-5" y="-6" width="3" height="12" rx="1" className="ops-chamber-gate-bar" />
          <rect x="2" y="-6" width="3" height="12" rx="1" className="ops-chamber-gate-bar" />
          {a.gates.length > 1 && <text y="-18" className="ops-chamber-gate-count">{a.gates.length}</text>}
        </g>
      )}
    </g>
  )
}

function AgentNode({ agent: a, now, selected, onSelect }: { agent: ChamberAgent; now: number; selected: boolean; onSelect: () => void }) {
  const n = NODE[a.agent]
  const latest = a.traffic[0]
  const justNow = latest ? now - Date.parse(latest.at) < 60_000 : false
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected}
      className={`ops-chamber-node is-${a.state} ${justNow ? 'is-pulse' : ''} ${selected ? 'is-selected' : ''} ${a.gates.length ? 'is-gated' : ''}`}
      style={{ left: `${(n.x / W) * 100}%`, top: `${(n.y / H) * 100}%`, ['--accent' as string]: n.accent }}>
      <span className="ops-chamber-node-head">
        <strong>{a.agent}</strong>
        <span className="ops-chamber-state"><i aria-hidden="true" />{a.stateLabel}</span>
      </span>
      <span className="ops-chamber-node-role">{a.nativeName ? `${a.nativeName} · ` : ''}{n.role}</span>
      <span className="ops-chamber-node-task">{a.currentTask ?? (a.state === 'idle' ? 'No task in progress' : a.state === 'disabled' ? 'Not accepting work' : 'No work queued')}</span>
      <span className="ops-chamber-node-counts">
        <span title="Waiting tasks">{a.pending} queued</span>
        <span title="Running tasks">{a.running} running</span>
        {a.dead > 0 && <span className="is-bad" title="Tasks that exhausted their retries">{a.dead} dead</span>}
        {a.gates.length > 0 && <span className="is-gate" title="Proposals held for a person">{a.gates.length} awaiting approval</span>}
      </span>
    </button>
  )
}

function ChamberDetail({ state, selected, onSelect, loading }: { state: ChamberState; selected: Selection; onSelect: (s: Selection) => void; loading: boolean }) {
  if (loading) return <aside className="ops-chamber-detail"><p className="ops-muted">Loading the orchestration state…</p></aside>
  if (selected.kind === 'core') {
    const beat = state.agents.map((a) => a.lastHeartbeatAt).filter(Boolean).sort().at(-1) ?? null
    return (
      <aside className="ops-chamber-detail" aria-live="polite">
        <p className="ops-eyebrow">Orchestrator</p>
        <h2>{state.workerRunning ? 'Routing work to the agents' : 'Worker not running'}</h2>
        <p className="ops-muted">
          {state.workerRunning
            ? 'The worker is sending heartbeats. Events are routed to agents as tasks; consequential proposals wait for the approvals shown on the pathways.'
            : 'No worker is sending heartbeats, so no events are being processed. Queued tasks stay queued and nothing on this page is being executed.'}
          {' '}Last heartbeat <Age at={beat} />.
        </p>
        <dl className="ops-chamber-facts">
          <div><dt>Autonomy cap</dt><dd>{state.cap ?? 'unknown'}</dd></div>
          <div><dt>Queued</dt><dd>{state.totals.pending}</dd></div>
          <div><dt>Running</dt><dd>{state.totals.running}</dd></div>
          <div><dt>Dead</dt><dd className={state.totals.dead ? 'is-bad' : ''}>{state.totals.dead}</dd></div>
          <div><dt>Awaiting a person</dt><dd className={state.totals.gates ? 'is-gate' : ''}>{state.totals.gates}</dd></div>
        </dl>
        <h3 className="ops-h3">Latest chain of work</h3>
        {state.latestChain ? (
          <>
            <p className="ops-muted">Actions sharing correlation <code>{state.latestChain.correlationId.slice(0, 8)}</code> {state.latestChain.simulated && <SimTag simulated />}</p>
            <ol className="ops-chamber-chain">
              {state.latestChain.steps.map((s, i) => (
                <li key={i} className={s.pendingGate ? 'is-gate' : ''}>
                  <button type="button" className="ops-link" onClick={() => onSelect({ kind: 'agent', agent: s.agent })}>{s.agent}</button>
                  <code>{s.label}</code>
                  <ActionStatusTag status={s.status} />
                  <Age at={s.at} />
                </li>
              ))}
            </ol>
          </>
        ) : <p className="ops-muted">No agent actions are recorded yet.</p>}
        <Link className="ops-link" to="/ops/orchestrator">Open the orchestrator →</Link>
      </aside>
    )
  }
  const a = state.agents.find((x) => x.agent === selected.agent)
  if (!a) return null
  const page = `/ops/${a.agent.toLowerCase()}`
  if (selected.kind === 'link') {
    return (
      <aside className="ops-chamber-detail" aria-live="polite">
        <p className="ops-eyebrow">Connection</p>
        <h2>Orchestrator ⇄ {a.agent}</h2>
        <p className="ops-muted">Events routed to {a.agent} as tasks, and actions {a.agent} proposed, recorded in the last {state.windowMinutes} minutes.</p>
        {a.gates.length > 0 && <GateList agent={a} />}
        <TrafficList traffic={a.traffic} empty={`Nothing travelled on this connection in the last ${state.windowMinutes} minutes.`} />
        <button type="button" className="ops-link" onClick={() => onSelect({ kind: 'agent', agent: a.agent })}>{a.agent} details →</button>
      </aside>
    )
  }
  return (
    <aside className="ops-chamber-detail" aria-live="polite">
      <p className="ops-eyebrow">{a.agent} {a.nativeName && <span className="ops-muted">· {a.nativeName}</span>}</p>
      <h2>{a.stateLabel}</h2>
      <p className="ops-muted">{NODE[a.agent].role}. Heartbeat <Age at={a.lastHeartbeatAt} />.</p>
      <p>{a.currentTask ?? 'No task in progress.'}</p>
      <dl className="ops-chamber-facts">
        <div><dt>Queued</dt><dd>{a.pending}</dd></div>
        <div><dt>Running</dt><dd>{a.running}</dd></div>
        <div><dt>Dead</dt><dd className={a.dead ? 'is-bad' : ''}>{a.dead}</dd></div>
        <div><dt>Failed actions</dt><dd className={a.failedActions ? 'is-bad' : ''}>{a.failedActions}</dd></div>
      </dl>
      {a.gates.length > 0 && <GateList agent={a} />}
      <h3 className="ops-h3">Recent activity</h3>
      <TrafficList traffic={a.traffic.slice(0, 6)} empty={`No recorded activity in the last ${state.windowMinutes} minutes.`} />
      <Link className="ops-link" to={page}>Open {a.agent} →</Link>
    </aside>
  )
}

function GateList({ agent: a }: { agent: ChamberAgent }) {
  return (
    <>
      <h3 className="ops-h3">Held for human approval</h3>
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
            <span className="ops-tag">{t.direction === 'in' ? 'task' : 'proposal'}</span>
            <span className="ops-clip">{t.label}</span>
            {t.simulated && <SimTag simulated />}
          </div>
          <p className="ops-muted">{t.direction === 'in' ? `Task ${t.status}` : t.detail}{t.direction === 'in' ? ` · ${t.detail}` : ''} · <Age at={t.at} /></p>
        </li>
      ))}
    </ul>
  )
}

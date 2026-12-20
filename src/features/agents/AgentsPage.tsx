import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, FlaskConical, PauseCircle, PlayCircle, RefreshCw, ShieldAlert, XCircle } from 'lucide-react'
import DashboardLayout from '../../components/DashboardLayout'
import { Button } from '../../components/ui/button'
import { apiRequest, idempotentPost, isBackendConnected } from '../../lib/apiClient'
import { AGENTS, type AgentName } from '../../../packages/contracts/index.ts'

/** Pipeline order: observe, triage, dispatch, communicate. */
const AGENT_ORDER: AgentName[] = ['NIRIKSHA', 'TATPAR', 'RAKSHA', 'SANDESH']
import './agents.css'

interface AgentRow { agent: AgentName; native_name: string; enabled: boolean; last_heartbeat_at: string | null; last_worker: string | null }
interface PolicyRow { action_type: string; agent: AgentName; description: string; mode_real: string; mode_simulated: string; consequential: boolean; approver_role: string }
interface GuardResult { guard: string; result: 'pass' | 'fail' | 'uncertain'; detail: Record<string, unknown> }
interface ActionRow {
  id: string
  agent: AgentName
  action_type: string
  target_id: string
  args: Record<string, unknown>
  rationale: string | null
  simulated: boolean
  resolved_mode: string
  guard_results: GuardResult[]
  status: string
  error: { code?: string; message?: string } | null
  executed_by_kind: 'agent' | 'human' | null
  decision_reason: string | null
  created_at: string
}
interface EventRow { id: number; event_type: string; aggregate_id: string; correlation_id: string; simulation_run_id: string | null; created_at: string }
interface MessageRow { id: string; audience: string; report_id: string | null; district: string | null; body: string; composed_by: string; simulation_run_id: string | null; published_at: string }
interface AgentState {
  agents: AgentRow[]
  policies: PolicyRow[]
  controls: { global_mode_cap: string; reason: string | null; set_at: string } | null
  actions: ActionRow[]
  events: EventRow[]
  messages: MessageRow[]
  queue: Record<string, { pending: number; running: number; dead: number }>
  viewerRole: 'helper' | 'admin'
}

const STATUS_LABEL: Record<string, string> = {
  executed: 'Executed',
  awaiting_approval: 'Awaiting approval',
  escalated: 'Escalated',
  shadowed: 'Shadow only',
  failed: 'Failed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
}

function timeAgo(iso: string | null, now: number): string {
  if (!iso) return 'never'
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  return `${Math.round(seconds / 3600)}h ago`
}

function SimTag({ simulated }: { simulated: boolean }) {
  return simulated
    ? <span className="agents-tag agents-tag-sim"><FlaskConical size={12} aria-hidden="true" /> SIMULATED</span>
    : <span className="agents-tag agents-tag-real">REAL</span>
}

function DecisionCard({ action, onDecide, busy }: { action: ActionRow; onDecide: (id: string, decision: 'approve' | 'reject', reason: string) => void; busy: boolean }) {
  const [reason, setReason] = useState('')
  const failing = action.guard_results.filter((g) => g.result !== 'pass')
  return (
    <article className={`agents-decision agents-decision-${action.status}`}>
      <header>
        <strong>{action.agent}</strong>
        <code>{action.action_type}</code>
        <span>{action.target_id}</span>
        <SimTag simulated={action.simulated} />
        <span className="agents-status">{STATUS_LABEL[action.status]}</span>
      </header>
      {action.rationale && <p>{action.rationale}</p>}
      {failing.length > 0 && (
        <ul className="agents-guards">
          {failing.map((g) => (
            <li key={g.guard}><AlertTriangle size={13} aria-hidden="true" /> {g.guard.replace(/_/g, ' ')}: {g.result}
              {Object.keys(g.detail ?? {}).length > 0 && <span> ({Object.entries(g.detail).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')})</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="agents-decision-controls">
        <input aria-label="Decision reason" placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Button size="sm" disabled={busy || reason.trim().length < 5} onClick={() => onDecide(action.id, 'approve', reason)}><CheckCircle2 /> Approve</Button>
        <Button size="sm" variant="outline" disabled={busy || reason.trim().length < 5} onClick={() => onDecide(action.id, 'reject', reason)}><XCircle /> Reject</Button>
      </div>
    </article>
  )
}

function AgentsPage() {
  const [state, setState] = useState<AgentState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(0)

  const load = useCallback(
    () =>
      apiRequest<AgentState>('/api/agents').then(
        (next) => {
          setState(next)
          setNow(Date.now())
          setError(null)
        },
        (err: unknown) => setError(err instanceof Error ? err.message : 'Agent state could not be loaded.'),
      ),
    [],
  )

  useEffect(() => {
    if (!isBackendConnected()) return
    const first = window.setTimeout(() => void load(), 0)
    const timer = window.setInterval(() => void load(), 5000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [load])

  const post = useCallback(async (body: Record<string, unknown>, success: string) => {
    setBusy(true)
    try {
      // Decisions are idempotent: a double click replays the first result.
      if (body.operation === 'decide') await idempotentPost('/api/agents', body)
      else await apiRequest('/api/agents', { method: 'POST', body: JSON.stringify(body) })
      setNotice(success)
      await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'The request failed.')
    } finally {
      setBusy(false)
    }
  }, [load])

  const pending = useMemo(() => (state?.actions ?? []).filter((a) => a.status === 'awaiting_approval' || a.status === 'escalated'), [state])
  const isAdmin = state?.viewerRole === 'admin'

  const changeCap = (mode: string) => {
    const reason = window.prompt(`Reason for setting the global autonomy cap to "${mode}"`)
    if (reason) void post({ operation: 'set_cap', mode, reason }, `Global cap set to ${mode}.`)
  }
  const toggleAgent = (agent: AgentRow) => {
    const reason = window.prompt(`Reason for ${agent.enabled ? 'pausing' : 'resuming'} ${agent.agent}`)
    if (reason) void post({ operation: 'set_agent_enabled', agent: agent.agent, enabled: !agent.enabled, reason }, `${agent.agent} ${agent.enabled ? 'paused' : 'resumed'}.`)
  }

  return (
    <DashboardLayout
      role="helper"
      title="Agent Orchestrator"
      description="NIRIKSHA, TATPAR, RAKSHA and SANDESH: autonomous agents under execution policies."
      eyebrow="HELPER WORKSPACE / ORCHESTRATOR"
      wide
    >
      <div className="agents-page">
        {!isBackendConnected() && <p className="agents-banner">The orchestrator needs the live backend. Local preview has no agent runtime.</p>}
        {error && <p className="agents-banner agents-banner-error">{error}</p>}
        {notice && <p className="agents-banner" role="status">{notice}</p>}

        <section className="agents-toolbar">
          <div>
            <span className="agents-label">Global autonomy cap</span>
            <strong className={`agents-cap agents-cap-${state?.controls?.global_mode_cap ?? 'unknown'}`}>{state?.controls?.global_mode_cap ?? '…'}</strong>
            {state?.controls?.reason && <span className="agents-muted">{state.controls.reason}</span>}
          </div>
          <div className="agents-toolbar-actions">
            {isAdmin && ['automatic', 'supervised', 'shadow'].map((mode) => (
              <Button key={mode} size="sm" variant={state?.controls?.global_mode_cap === mode ? 'default' : 'outline'} disabled={busy} onClick={() => changeCap(mode)}>
                {mode === 'shadow' ? <ShieldAlert /> : null}{mode}
              </Button>
            ))}
            {isAdmin && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void post({ operation: 'simulate' }, 'Simulated flood scenario started. Agents will act on it automatically.')}>
                <FlaskConical /> Run simulated flood
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => void load()}><RefreshCw /> Refresh</Button>
          </div>
        </section>
        <p className="agents-muted agents-disclaimer">
          Simulated scenarios validate agent decisions only. Results from simulations are not evidence of readiness for real-world autonomous dispatch.
        </p>

        <section className="agents-grid">
          {[...(state?.agents ?? [])].sort((a, b) => AGENT_ORDER.indexOf(a.agent) - AGENT_ORDER.indexOf(b.agent)).map((row) => {
            const def = AGENTS[row.agent]
            const queue = state?.queue[row.agent] ?? { pending: 0, running: 0, dead: 0 }
            const stale = !row.last_heartbeat_at || now - new Date(row.last_heartbeat_at).getTime() > 60_000
            return (
              <article key={row.agent} className={`agents-card ${row.enabled ? '' : 'agents-card-paused'}`}>
                <header>
                  <h2>{row.agent} <span lang="hi">{row.native_name}</span></h2>
                  <span className={`agents-dot ${stale ? 'agents-dot-stale' : 'agents-dot-live'}`} title={`Heartbeat ${timeAgo(row.last_heartbeat_at, now)}`} />
                </header>
                <p className="agents-card-title">{def.title}</p>
                <p className="agents-muted">{def.responsibility}</p>
                <dl>
                  <div><dt>Queue</dt><dd>{queue.pending} pending · {queue.running} running{queue.dead > 0 ? ` · ${queue.dead} dead` : ''}</dd></div>
                  <div><dt>Worker</dt><dd>{row.last_worker ?? 'not running'} · {timeAgo(row.last_heartbeat_at, now)}</dd></div>
                  <div><dt>Policies</dt><dd>{(state?.policies ?? []).filter((p) => p.agent === row.agent).map((p) => `${p.action_type.split('.')[1]}: ${p.mode_real}/${p.mode_simulated}`).join(' · ')}</dd></div>
                </dl>
                {isAdmin && (
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => toggleAgent(row)}>
                    {row.enabled ? <><PauseCircle /> Pause (shadow)</> : <><PlayCircle /> Resume</>}
                  </Button>
                )}
              </article>
            )
          })}
        </section>

        <section>
          <h2 className="agents-section-title">Needs a decision ({pending.length})</h2>
          {pending.length === 0 && <p className="agents-muted">Nothing is waiting. Routine work runs automatically within policy.</p>}
          {pending.map((action) => (
            <DecisionCard key={action.id} action={action} busy={busy}
              onDecide={(id, decision, reason) => void post({ operation: 'decide', actionId: id, decision, reason, datasetMode: action.simulated ? 'replay' : 'live_demo' }, `Action ${decision === 'approve' ? 'approved' : 'rejected'}.`)} />
          ))}
        </section>

        <div className="agents-columns">
          <section>
            <h2 className="agents-section-title">Agent activity</h2>
            <table className="agents-table">
              <thead><tr><th>When</th><th>Agent</th><th>Action</th><th>Target</th><th>Mode</th><th>Result</th></tr></thead>
              <tbody>
                {(state?.actions ?? []).map((a) => (
                  <tr key={a.id}>
                    <td>{timeAgo(a.created_at, now)}</td>
                    <td>{a.agent}</td>
                    <td><code>{a.action_type.split('.')[1]}</code> <SimTag simulated={a.simulated} /></td>
                    <td>{typeof a.args.district === 'string' ? `${a.args.district} district` : a.target_id.length > 12 ? `${a.target_id.slice(0, 8)}…` : a.target_id}</td>
                    <td>{a.resolved_mode}</td>
                    <td className={`agents-result-${a.status}`}>
                      {STATUS_LABEL[a.status] ?? a.status}
                      {a.status === 'executed' && a.executed_by_kind === 'human' ? ' (approved)' : ''}
                      {a.error?.code ? ` · ${a.error.code}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section>
            <h2 className="agents-section-title">SANDESH messages</h2>
            <ul className="agents-messages">
              {(state?.messages ?? []).map((m) => (
                <li key={m.id}>
                  <div><SimTag simulated={Boolean(m.simulation_run_id)} /> <span className="agents-muted">{m.audience === 'public' ? `Public · ${m.district}` : `Citizen · ${m.report_id}`} · {m.composed_by} · {timeAgo(m.published_at, now)}</span></div>
                  <p>{m.body}</p>
                </li>
              ))}
            </ul>
            <h2 className="agents-section-title">Event stream</h2>
            <ul className="agents-events">
              {(state?.events ?? []).slice(0, 25).map((e) => (
                <li key={e.id}><code>#{e.id}</code> {e.event_type} <span className="agents-muted">{e.correlation_id.slice(0, 12)} · {timeAgo(e.created_at, now)}</span>{e.simulation_run_id ? ' · sim' : ''}</li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </DashboardLayout>
  )
}

export default AgentsPage

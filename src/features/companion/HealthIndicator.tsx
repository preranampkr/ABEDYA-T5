import { useCallback, useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, CircleHelp, FlaskConical, OctagonAlert } from 'lucide-react'
import type { Health, ServiceStatus } from './api'
import { useCompanionSource } from './source'
import { CompanionError } from './errors'

const POLL_MS = 15_000

type State =
  | { kind: 'loading' }
  | { kind: 'idle' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; mode: string; live: boolean; text: string; agents: Health['agents'] | null; checkedAt: string }

/**
 * Polls worker health. Responders get the server's per-agent TTL verdict; citizens
 * get only the effective mode. Whenever automation is not live, a banner that
 * cannot be dismissed says DEGRADED or MANUAL MODE; it never shows "automatic"
 * while nothing runs. An unreadable status is shown as unknown, never as healthy.
 */
function useServiceHealth(audience: 'citizen' | 'responder') {
  const companion = useCompanionSource()
  const [state, setState] = useState<State>({ kind: 'loading' })
  const load = useCallback(async () => {
    try {
      if (audience === 'responder') {
        const h = await companion.health()
        setState({ kind: 'ok', mode: h.effectiveMode, live: h.automationLive, text: h.reason ?? `Automation ${h.effectiveMode}: every agent reported within ${h.ttl.healthySeconds} s.`, agents: h.agents, checkedAt: h.checkedAt })
      } else {
        const s: ServiceStatus = await companion.serviceStatus()
        setState({ kind: 'ok', mode: s.effectiveMode, live: s.automationLive, text: s.message, agents: null, checkedAt: s.checkedAt })
      }
    } catch (e) {
      // A public reporter with no session yet has nothing to check against.
      if (e instanceof CompanionError && e.code === 'no_session') return setState({ kind: 'idle' })
      setState({ kind: 'error', message: e instanceof Error ? e.message : 'Status unavailable' })
    }
  }, [audience, companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), POLL_MS)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load])
  return state
}

const AGENT_STATE: Record<string, string> = { healthy: 'connected', stale: 'stale', dead: 'no heartbeat', never: 'never connected', disabled: 'switched off' }

export default function HealthIndicator({ audience }: { audience: 'citizen' | 'responder' }) {
  const source = useCompanionSource()
  if (source.kind === 'demo') {
    return (
      <div className="cmp-health is-demo" role="status">
        <FlaskConical size={18} aria-hidden="true" />
        <div><strong>Practice · simulated data</strong><span>Nothing here is a real emergency. Reports and updates stay in this browser and never reach responders or ABHEDYA operations. For a real emergency, use Report an emergency.</span></div>
      </div>
    )
  }
  return <LiveHealth audience={audience} />
}

function LiveHealth({ audience }: { audience: 'citizen' | 'responder' }) {
  const state = useServiceHealth(audience)
  if (state.kind === 'idle') return null
  if (state.kind === 'loading') return <p className="cmp-health is-loading" role="status"><CircleHelp size={16} aria-hidden="true" /> Checking automation status…</p>
  if (state.kind === 'error') {
    return (
      <div className="cmp-health is-unknown" role="alert">
        <OctagonAlert size={18} aria-hidden="true" />
        <div><strong>Status unknown</strong><span>{audience === 'responder' ? 'Treat automation as stopped and act directly.' : 'Your report is still recorded when you submit it.'}</span></div>
      </div>
    )
  }
  if (state.live) {
    return <p className="cmp-health is-live" role="status"><CircleCheck size={16} aria-hidden="true" /> Automation running ({state.mode})</p>
  }
  const manual = state.mode === 'manual'
  return (
    <div className={`cmp-health ${manual ? 'is-manual' : 'is-degraded'}`} role="alert">
      {manual ? <OctagonAlert size={18} aria-hidden="true" /> : <CircleAlert size={18} aria-hidden="true" />}
      <div>
        <strong>{manual ? 'Manual mode' : 'Degraded'}</strong>
        <span>{state.text}</span>
        {state.agents && (
          <ul className="cmp-health-agents">
            {state.agents.map((a) => (
              <li key={a.agent} className={`is-${a.state}`}>
                {a.agent}: {AGENT_STATE[a.state] ?? a.state}{a.ageSeconds !== null && a.state !== 'healthy' ? ` (${a.ageSeconds < 3600 ? `${Math.round(a.ageSeconds / 60)} min` : `${Math.round(a.ageSeconds / 3600)} h`} ago)` : ''}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { TriangleAlert } from 'lucide-react'
import { useOps } from '../OpsContext'
import { AGENT_ORDER, reportsToMatch, scopeOf, summariseAgents } from '../model'

function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])
  return online
}

/** Its own one-second clock, so the rest of the workspace does not re-render every second. */
function WallClock() {
  const [t, setT] = useState(() => new Date())
  useEffect(() => {
    const id = window.setInterval(() => setT(new Date()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const off = -t.getTimezoneOffset()
  const zone = `UTC${off >= 0 ? '+' : '−'}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${String(Math.abs(off) % 60).padStart(2, '0')}` : ''}`
  return (
    <div className="cx-readout cx-clock">
      <dt>Local · {zone}</dt>
      <dd><time dateTime={t.toISOString()}>{t.toLocaleTimeString('en-GB', { hour12: false })}</time></dd>
    </div>
  )
}

const MODE_WORD: Record<string, string> = {
  automatic: 'Automatic', supervised: 'Supervised', shadow: 'Shadow', degraded: 'Degraded', manual: 'Manual',
}

/**
 * The operational header: area, dataset, automation as the server reports it, the worker's last
 * heartbeat, connectivity, and the server-computed figures. Decisions adds the possible duplicate
 * reports waiting for a match review, which the server figure (agent proposals) leaves out.
 */
export default function OperationalHeader() {
  const { snapshot, incidents, errors, mode, now } = useOps()
  const online = useOnline()
  const s = snapshot.situation
  const health = snapshot.health
  const v = (n: number | undefined) => (n === undefined ? '–' : String(n).padStart(2, '0'))
  const matches = reportsToMatch(incidents, scopeOf(mode)).length
  const decisions = s ? s.pendingDecisions + matches : undefined
  const beats = (health?.agents ?? []).filter((a) => a.ageSeconds !== null).sort((a, b) => (a.ageSeconds ?? 0) - (b.ageSeconds ?? 0))
  const freshest = beats[0] ?? null
  const agents = summariseAgents(snapshot, now)
  const automation = errors.health ? { tone: 'bad', word: 'Unknown', sub: 'Health check failed: act directly' }
    : !health ? { tone: 'plain', word: '…', sub: 'Checking' }
    : health.automationLive ? { tone: 'ok', word: MODE_WORD[health.effectiveMode] ?? health.effectiveMode, sub: health.effectiveMode === 'supervised' ? 'People approve' : `Cap ${health.configuredCap ?? '–'}` }
    : { tone: health.effectiveMode === 'manual' ? 'bad' : 'wait', word: MODE_WORD[health.effectiveMode] ?? health.effectiveMode, sub: health.reason ?? 'Not in effect' }
  const dataset = mode === 'live_demo' ? 'Live records' : mode === 'replay' ? 'Replay · simulated' : 'QA · all data'

  return (
    <section className="cx-ophead" aria-label="Operational status">
      <div className="cx-ident">
        <p className="cx-kicker">Operational area · {dataset}</p>
        <h1>Udupi District <span>Flood response</span></h1>
      </div>

      <dl className="cx-readouts">
        <div className={`cx-readout is-${automation.tone}`} title={health?.reason ?? undefined}>
          <dt>Automation</dt>
          <dd><i className="cx-dot" aria-hidden="true" />{automation.word}<small>{automation.sub}</small></dd>
        </div>
        <div className={`cx-readout ${!freshest ? '' : (freshest.ageSeconds ?? 999) <= (health?.ttl.healthySeconds ?? 90) ? 'is-ok' : 'is-wait'}`}>
          <dt>Worker</dt>
          <dd>
            <i className="cx-dot" aria-hidden="true" />{freshest ? `${freshest.ageSeconds} s ago` : '—'}
            <small>{agents.filter((a) => a.heartbeat === 'live').length}/{AGENT_ORDER.length} agents · {freshest?.lastWorker ?? 'no heartbeat'}</small>
          </dd>
        </div>
        <div className={`cx-readout ${online ? 'is-ok' : 'is-bad'}`} role="status">
          <dt>Link</dt>
          <dd><i className="cx-dot" aria-hidden="true" />{online ? 'Online' : 'Offline'}<small>{online ? 'Live updates' : 'Showing last data'}</small></dd>
        </div>
        <WallClock />
      </dl>

      {errors.situation && !s ? <p className="cx-figs-error">Figures unavailable: {errors.situation}</p> : (
        <dl className={`cx-figs${errors.situation ? ' is-stale' : ''}`} title={errors.situation ? 'Not refreshed: these are the last figures received' : s ? `Computed by the server at ${new Date(s.computedAt).toLocaleTimeString('en-GB')}` : undefined}>
          <div className="is-bad"><dt>Critical</dt><dd>{v(s?.incidents.critical)}</dd></div>
          <div className="is-high"><dt>High</dt><dd>{v(s?.incidents.high)}</dd></div>
          <div><dt>Open</dt><dd>{v(s?.incidents.open)}</dd></div>
          <div><dt>Units ready</dt><dd>{v(s?.units.available)}<small>/{v(s?.units.total)}</small></dd></div>
          <div><dt>Deployed</dt><dd>{v(s?.units.deployed)}</dd></div>
          <div className={decisions ? 'is-wait' : ''} title={matches ? `${s?.pendingDecisions ?? 0} agent proposals and ${matches} possible duplicate reports wait for a person` : undefined}>
            <dt>Decisions</dt>
            <dd>
              {decisions ? <Link to={s?.pendingDecisions ? '/ops/orchestrator' : '/ops/niriksha'}>{v(decisions)}</Link> : v(decisions)}
              {matches > 0 && <small><Link to="/ops/niriksha">{matches} match{matches === 1 ? '' : 'es'}</Link></small>}
            </dd>
          </div>
        </dl>
      )}

      {s && !s.invariant.ok && (
        <p className="cx-invariant" role="alert">
          <TriangleAlert size={14} aria-hidden="true" /> Unit records disagree: {s.invariant.unitsWithOrderNotDeployed.length > 0
            ? `${s.invariant.unitsWithOrderNotDeployed.join(', ')} has an active order but is not marked deployed`
            : 'active orders exceed deployed units'}. Check before dispatching.
        </p>
      )}
    </section>
  )
}

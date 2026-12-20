import { Suspense, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Activity, Bot, Brain, Eye, LayoutDashboard, LogOut, Maximize2, Menu, Minimize2, Network, Radio, FlaskConical, CloudRain, RefreshCw, ShieldCheck, Users, X } from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import { isSupabaseConfigured } from '../../lib/supabase'
import { OpsProvider, useOps } from './OpsContext'
import { ageLabel, freshness, isPendingDecision, type DatasetMode } from './model'
import './ops.css'

const NAV = [
  { to: '/ops', label: 'Command Centre', icon: LayoutDashboard, end: true },
  { to: '/ops/niriksha', label: 'NIRIKSHA', sub: 'Incoming reports', icon: Eye },
  { to: '/ops/environment', label: 'ENVIRONMENT', sub: 'Rain, rivers, satellites', icon: CloudRain },
  { to: '/ops/tatpar', label: 'TATPAR', sub: 'Incident severity', icon: Brain },
  { to: '/ops/raksha', label: 'RAKSHA', sub: 'Rescue resources', icon: Users },
  { to: '/ops/coordination', label: 'COORDINATION', sub: 'Coverage and competing demand', icon: Network },
  { to: '/ops/whatif', label: 'WHAT-IF', sub: 'Test a change on a copy', icon: FlaskConical },
  { to: '/ops/orchestrator', label: 'ORCHESTRATOR', sub: 'Automation and approvals', icon: Bot },
  // Demoted: SANDESH records drafts only until a real delivery transport exists.
  { to: '/ops/sandesh', label: 'SANDESH', sub: 'Citizen messages · in-app only', icon: Radio },
]

function Freshness() {
  const { loadedAt, now, loading, refresh, fatalError } = useOps()
  const state = freshness(loadedAt, now)
  return (
    <div className={`ops-fresh ops-fresh-${fatalError ? 'error' : state}`} role="status" aria-live="polite">
      <Activity size={13} aria-hidden="true" />
      <span>
        {fatalError ? 'Update failed' : state === 'loading' ? 'Loading live data…' : `Updated ${ageLabel(new Date(loadedAt!).toISOString(), now)}`}
        {state === 'stale' && !fatalError && ' · may be out of date'}
      </span>
      <button type="button" onClick={() => void refresh()} disabled={loading} aria-label="Refresh now" title="Refresh now">
        <RefreshCw size={13} className={loading ? 'ops-spin' : undefined} aria-hidden="true" />
      </button>
    </div>
  )
}

/**
 * The server-derived automation state. Whenever heartbeats are stale or dead the
 * screen says so in a banner that cannot be dismissed: it never shows the
 * configured "automatic" mode while nothing is running.
 */
function HealthBanner() {
  const { snapshot, errors } = useOps()
  const health = snapshot.health
  if (errors.health) {
    return <p className="ops-banner ops-banner-bad" role="alert"><strong>Automation state unknown.</strong> The system health check failed, so treat automation as stopped and act directly.</p>
  }
  if (!health || health.automationLive) return null
  const manual = health.effectiveMode === 'manual'
  return (
    <div className={`ops-health-banner ${manual ? 'is-manual' : 'is-degraded'}`} role="alert">
      <strong>{manual ? 'Manual mode' : 'Degraded'}</strong>
      <span>{health.reason}</span>
      {health.configuredCap && <span className="ops-health-cap">Configured: {health.configuredCap} (not in effect)</span>}
    </div>
  )
}

function ScopeSwitch() {
  const { mode, setMode, hidden } = useOps()
  const options: Array<[DatasetMode, string, string]> = [
    ['live_demo', 'Live', 'Live records only. Staging test data and simulations are excluded.'],
    ['replay', 'Replay', 'Simulated scenarios only, such as the Udupi flood replay.'],
    ['qa', 'QA: all data', 'Everything, including staging validation records. For testing only.'],
  ]
  const hiddenCount = hidden.reports + hidden.units
  return (
    <div className="ops-scope" role="group" aria-label="Dataset">
      {options.map(([value, label, title]) => (
        <button key={value} type="button" aria-pressed={mode === value} title={title} onClick={() => setMode(value)} className={mode === value ? `is-on is-${value}` : undefined}>{label}</button>
      ))}
      {hiddenCount > 0 && <span className="ops-scope-hidden" title="Staging validation records are hidden outside QA mode.">{hiddenCount} test records hidden</span>}
    </div>
  )
}

function Shell() {
  const { role, snapshot, mode, fatalError, refresh } = useOps()
  const { signOut, profile } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [open, setOpen] = useState(false)
  const decisions = (snapshot.actions ?? []).filter(isPendingDecision).length
  const query = mode === 'live_demo' ? '' : `?mode=${mode}`
  // Kiosk: ?kiosk=1 hides navigation for a wall display and asks for browser fullscreen.
  const kiosk = new URLSearchParams(location.search).get('kiosk') === '1'
  const setKiosk = (on: boolean) => {
    const params = new URLSearchParams(location.search)
    if (on) params.set('kiosk', '1'); else params.delete('kiosk')
    navigate({ pathname: location.pathname, search: params.toString() ? `?${params}` : '' }, { replace: true })
    if (on) void document.documentElement.requestFullscreen?.().catch(() => undefined)
    else if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
  }
  const items = role === 'admin' ? [...NAV, { to: '/ops/admin', label: 'ADMINISTRATION', sub: 'Access and audit', icon: ShieldCheck }] : NAV

  return (
    <div className={`ops-app ${kiosk ? 'is-kiosk' : ''}`}>
      {kiosk && <button type="button" className="ops-btn ops-btn-neutral ops-kiosk-exit" onClick={() => setKiosk(false)}><Minimize2 size={15} aria-hidden="true" /> Exit wall display</button>}
      <aside className={`ops-sidebar ${open ? 'is-open' : ''}`} aria-label="Operations navigation">
        <div className="ops-sidebar-head">
          <Link to="/ops" className="ops-brand-row" aria-label="ABHEDYA operations home">
            <ChamberMark />
            <span className="ops-wordmark"><strong>ABHEDYA</strong><small lang="hi">अभेद्य · operations</small></span>
          </Link>
          <button type="button" className="ops-icon-btn ops-only-mobile" onClick={() => setOpen(false)} aria-label="Close navigation"><X size={16} /></button>
        </div>
        <p className="ops-sidebar-role">{role === 'admin' ? 'Administrator' : 'Responder'} · {profile?.display_name}</p>
        <nav>
          {items.map((item) => {
            const Icon = item.icon
            return (
              <NavLink key={item.to} data-agent={item.label} to={`${item.to}${query}`} end={item.end} className={({ isActive }) => `ops-nav ${isActive ? 'is-active' : ''}`} onClick={() => setOpen(false)}>
                <Icon size={16} aria-hidden="true" />
                <span><strong>{item.label}</strong>{item.sub && <small>{item.sub}</small>}</span>
                {item.to === '/ops/orchestrator' && decisions > 0 && <em className="ops-nav-badge" aria-label={`${decisions} pending decisions`}>{decisions}</em>}
              </NavLink>
            )
          })}
        </nav>
        <div className="ops-sidebar-foot">
          {role === 'helper' && <NavLink to="/helper/dashboard" className="ops-nav-small">Classic helper workspace</NavLink>}
          {role === 'admin' && <NavLink to="/admin/users" className="ops-nav-small">Classic admin pages</NavLink>}
          <button type="button" className="ops-nav-small" onClick={async () => { await signOut(); navigate('/', { replace: true }) }}>
            Sign out <LogOut size={13} aria-hidden="true" />
          </button>
        </div>
      </aside>
      <div className="ops-main">
        <header className="ops-topbar">
          <button type="button" className="ops-icon-btn ops-only-mobile" onClick={() => setOpen(true)} aria-label="Open navigation"><Menu size={18} /></button>
          <span className="ops-topbar-title">ABHEDYA · Flood response operations</span>
          <ScopeSwitch />
          <Freshness />
          <button type="button" className="ops-icon-btn" onClick={() => setKiosk(true)} aria-label="Wall display: full screen without navigation" title="Wall display"><Maximize2 size={16} /></button>
        </header>
        <HealthBanner />
        {!isSupabaseConfigured && <p className="ops-banner ops-banner-bad">Supabase is not configured: no live data is available in this environment.</p>}
        {fatalError && (
          <p className="ops-banner ops-banner-bad" role="alert">
            Live data could not be loaded: {fatalError} <button type="button" className="ops-btn ops-btn-neutral" onClick={() => void refresh()}>Retry</button>
          </p>
        )}
        <main className="ops-content" key={location.pathname}>
          <Suspense fallback={<p className="ops-state" role="status">Loading page…</p>}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  )
}

export default function OpsLayout() {
  return (
    <OpsProvider>
      <Shell />
    </OpsProvider>
  )
}

/** The orchestration chamber as a static emblem: a core conducting four agents. */
function ChamberMark() {
  return (
    <svg className="ops-chamber-mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="8" fill="rgba(255,255,255,.06)" stroke="rgba(220,255,236,.25)" />
      <path d="M16 16 L7 8 M16 16 L25 8 M16 16 L25 24 M16 16 L7 24" stroke="rgba(220,255,236,.35)" strokeWidth="1" />
      <circle cx="16" cy="16" r="4.5" fill="#8ee6b9" />
      <circle cx="7" cy="8" r="2.2" fill="#7bd0ff" />
      <circle cx="25" cy="8" r="2.2" fill="#c4b5fd" />
      <circle cx="25" cy="24" r="2.2" fill="#6ee7b7" />
      <circle cx="7" cy="24" r="2.2" fill="#f9a8d4" />
    </svg>
  )
}

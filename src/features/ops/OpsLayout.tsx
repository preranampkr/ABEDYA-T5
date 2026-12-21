import { Suspense, useState } from 'react'
import '@fontsource/syne/600.css'
import '@fontsource/syne/700.css'
import '@fontsource/commissioner/400.css'
import '@fontsource/commissioner/500.css'
import '@fontsource/commissioner/600.css'
import '@fontsource/reddit-mono/400.css'
import '@fontsource/reddit-mono/500.css'
import '@fontsource/reddit-mono/600.css'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Activity, Bot, Brain, Eye, LayoutDashboard, LogOut, Maximize2, Menu, Minimize2, PanelLeftClose, PanelLeftOpen, Network, Radio, FlaskConical, CloudRain, RefreshCw, ShieldCheck, Users, X } from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import { isSupabaseConfigured } from '../../lib/supabase'
import { OpsProvider, useOps } from './OpsContext'
import { ageLabel, freshness, inScope, isPendingDecision, reportsToMatch, scopeOf, type DatasetMode } from './model'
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
  const { incidents, role, snapshot, mode, fatalError, refresh } = useOps()
  const { signOut, profile } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [open, setOpen] = useState(false)
  // Icon rail: the Command Centre starts with it so the workspace gets the full width; the choice is remembered.
  const [railPref, setRailPref] = useState<string | null>(() => { try { return localStorage.getItem('abhedya.ops.rail') } catch { return null } })
  const rail = railPref === null ? location.pathname === '/ops' : railPref === '1'
  const toggleRail = () => {
    const next = rail ? '0' : '1'
    setRailPref(next)
    try { localStorage.setItem('abhedya.ops.rail', next) } catch { /* private mode: not remembered */ }
  }
  const decisions = (snapshot.actions ?? []).filter((a) => isPendingDecision(a) && inScope(!!a.simulation_run_id, scopeOf(mode))).length
  const matches = reportsToMatch(incidents, scopeOf(mode)).length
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
    <div className={`ops-app ${kiosk ? 'is-kiosk' : ''} ${rail ? 'is-rail' : ''}`}>
      {kiosk && <button type="button" className="ops-btn ops-btn-neutral ops-kiosk-exit" onClick={() => setKiosk(false)}><Minimize2 size={15} aria-hidden="true" /> Exit wall display</button>}
      <aside className={`ops-sidebar ${open ? 'is-open' : ''}`} aria-label="Operations navigation">
        <div className="ops-sidebar-head">
          <Link to="/ops" className="ops-brand-row" aria-label="ABHEDYA operations home">
            <ChamberMark />
            <span className="ops-wordmark"><strong>ABHEDYA</strong><small lang="hi">अभेद्य · operations</small></span>
          </Link>
          <button type="button" className="ops-icon-btn ops-only-mobile" onClick={() => setOpen(false)} aria-label="Close navigation"><X size={16} /></button>
          <button type="button" className="ops-icon-btn ops-rail-toggle" onClick={toggleRail} aria-pressed={rail} aria-label={rail ? 'Expand navigation' : 'Collapse navigation to icons'} title={rail ? 'Expand navigation' : 'Collapse navigation'}>
            {rail ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>
        <p className="ops-sidebar-role">{role === 'admin' ? 'Administrator' : 'Responder'} · {profile?.display_name}</p>
        <nav>
          {items.map((item) => {
            const Icon = item.icon
            return (
              <NavLink key={item.to} data-agent={item.label} to={`${item.to}${query}`} end={item.end} title={rail ? item.label : undefined} className={({ isActive }) => `ops-nav ${isActive ? 'is-active' : ''}`} onClick={() => setOpen(false)}>
                <Icon size={16} aria-hidden="true" />
                <span><strong>{item.label}</strong>{item.sub && <small>{item.sub}</small>}</span>
                {item.to === '/ops/niriksha' && matches > 0 && <em className="ops-nav-badge" aria-label={`${matches} possible duplicates to review`}>{matches}</em>}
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

/** ABHEDYA emblem: a framed core with four bearings, one per agent. Monochrome. */
function ChamberMark() {
  return (
    <svg className="ops-chamber-mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect x="1.5" y="1.5" width="29" height="29" fill="none" stroke="#eae8e1" strokeWidth="1.25" />
      <path d="M16 6 L26 16 L16 26 L6 16 Z" fill="none" stroke="#eae8e1" strokeWidth="1.4" />
      <path d="M16 1.5V5M16 27v3.5M1.5 16H5M27 16h3.5" stroke="#eae8e1" strokeWidth="1.25" />
      <rect x="13.5" y="13.5" width="5" height="5" fill="#eae8e1" />
    </svg>
  )
}

import { Suspense, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Activity, Bot, Brain, Eye, LayoutDashboard, LogOut, Menu, Radio, RefreshCw, ShieldCheck, Users, X } from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import { isSupabaseConfigured } from '../../lib/supabase'
import Brand from '../../components/Brand'
import { OpsProvider, useOps } from './OpsContext'
import { ageLabel, freshness, isPendingDecision, type Scope } from './model'
import './ops.css'

const NAV = [
  { to: '/ops', label: 'Command Centre', icon: LayoutDashboard, end: true },
  { to: '/ops/niriksha', label: 'NIRIKSHA', sub: 'Incident intelligence', icon: Eye },
  { to: '/ops/tatpar', label: 'TATPAR', sub: 'Assessment', icon: Brain },
  { to: '/ops/raksha', label: 'RAKSHA', sub: 'Resource allocation', icon: Users },
  { to: '/ops/sandesh', label: 'SANDESH', sub: 'Communication', icon: Radio },
  { to: '/ops/orchestrator', label: 'ORCHESTRATOR', sub: 'Autonomous operations', icon: Bot },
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

function ScopeSwitch() {
  const { scope, setScope } = useOps()
  const options: Array<[Scope, string]> = [['all', 'All records'], ['real', 'Real only'], ['simulated', 'Simulated only']]
  return (
    <div className="ops-scope" role="group" aria-label="Record scope">
      {options.map(([value, label]) => (
        <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)} className={scope === value ? 'is-on' : undefined}>{label}</button>
      ))}
    </div>
  )
}

function Shell() {
  const { role, snapshot, scope, fatalError, refresh } = useOps()
  const { signOut, profile } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [open, setOpen] = useState(false)
  const decisions = (snapshot.actions ?? []).filter(isPendingDecision).length
  const query = scope === 'all' ? '' : `?scope=${scope}`
  const items = role === 'admin' ? [...NAV, { to: '/ops/admin', label: 'ADMINISTRATION', sub: 'Access and audit', icon: ShieldCheck }] : NAV

  return (
    <div className="ops-app">
      <aside className={`ops-sidebar ${open ? 'is-open' : ''}`} aria-label="Operations navigation">
        <div className="ops-sidebar-head">
          <Brand />
          <button type="button" className="ops-icon-btn ops-only-mobile" onClick={() => setOpen(false)} aria-label="Close navigation"><X size={16} /></button>
        </div>
        <p className="ops-sidebar-role">{role === 'admin' ? 'Administrator' : 'Responder'} · {profile?.display_name}</p>
        <nav>
          {items.map((item) => {
            const Icon = item.icon
            return (
              <NavLink key={item.to} to={`${item.to}${query}`} end={item.end} className={({ isActive }) => `ops-nav ${isActive ? 'is-active' : ''}`} onClick={() => setOpen(false)}>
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
        </header>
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

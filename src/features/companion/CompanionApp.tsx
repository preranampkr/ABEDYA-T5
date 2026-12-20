import { HardHat, LogOut, Siren } from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import { liveSource } from './api'
import { CompanionSourceContext } from './source'
import HealthIndicator from './HealthIndicator'
import VictimMode from './VictimMode'
import HelperMode from './HelperMode'
import RaceCheckPanel from './RaceCheckPanel'
import './companion.css'

/**
 * Signed-in ABHEDYA Companion (/companion/live), backed by the real API. The mode
 * follows the account's role and cannot be switched client-side: citizens get the
 * Victim experience, responders and administrators the Responder experience. The
 * server enforces the same split on every call. It has no links into the Command
 * Centre: the two applications keep separate navigation.
 */
export default function CompanionApp() {
  const { profile, signOut } = useAuth()
  const role = profile?.role
  const helper = role === 'helper' || role === 'admin'
  return (
    <CompanionSourceContext.Provider value={liveSource}>
      <div className="cmp-app">
        <header className="cmp-header">
          <p className="cmp-brand">
            {helper ? <HardHat size={20} aria-hidden="true" /> : <Siren size={20} aria-hidden="true" />}
            <strong>ABHEDYA Companion</strong> <span>{helper ? 'Responder' : 'Victim'}</span>
          </p>
          <nav className="cmp-nav">
            <span className="cmp-muted">{profile?.display_name}</span>
            <button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => void signOut()}><LogOut size={16} aria-hidden="true" /> Sign out</button>
          </nav>
        </header>
        <main className="cmp-main">
          <HealthIndicator audience={helper ? 'responder' : 'citizen'} />
          {helper ? <HelperMode isAdmin={role === 'admin'} /> : <VictimMode />}
          {role === 'admin' && <RaceCheckPanel />}
        </main>
      </div>
    </CompanionSourceContext.Provider>
  )
}

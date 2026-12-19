import { Link } from 'react-router-dom'
import { HardHat, LogOut, Siren } from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import HealthIndicator from './HealthIndicator'
import VictimMode from './VictimMode'
import HelperMode from './HelperMode'
import RaceCheckPanel from './RaceCheckPanel'
import './companion.css'

/**
 * ABHEDYA companion. The mode follows the signed-in role and cannot be switched
 * client-side: citizens get Victim mode, responders and administrators Helper mode.
 * The server enforces the same split on every call.
 */
export default function CompanionApp() {
  const { profile, signOut } = useAuth()
  const role = profile?.role
  const helper = role === 'helper' || role === 'admin'
  return (
    <div className="cmp-app">
      <header className="cmp-header">
        <p className="cmp-brand">
          {helper ? <HardHat size={20} aria-hidden="true" /> : <Siren size={20} aria-hidden="true" />}
          <strong>ABHEDYA</strong> <span>{helper ? 'Responder' : 'Help'}</span>
        </p>
        <nav className="cmp-nav">
          {helper && <Link to="/ops">Operations</Link>}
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
  )
}

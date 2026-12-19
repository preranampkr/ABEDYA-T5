import { Link } from 'react-router-dom'
import { ArrowLeft, Siren } from 'lucide-react'
import { publicVictimSource } from './publicVictim'
import { CompanionSourceContext } from './source'
import HealthIndicator from './HealthIndicator'
import VictimMode from './VictimMode'
import './companion.css'

/**
 * /companion/victim: public emergency reporting, no registration screen. Reports go
 * to the real ABHEDYA backend through /api/companion under an anonymous session that
 * is created on the first report and marked as an unverified identity. Separate from
 * the Command Centre: no shared navigation.
 */
export default function CompanionPublicVictim() {
  return (
    <CompanionSourceContext.Provider value={publicVictimSource}>
      <div className="cmp-app">
        <header className="cmp-header">
          <p className="cmp-brand"><Siren size={20} aria-hidden="true" /><strong>ABHEDYA Companion</strong> <span>Report an emergency</span></p>
          <nav className="cmp-nav"><Link to="/companion"><ArrowLeft size={16} aria-hidden="true" /> Back</Link></nav>
        </header>
        <main className="cmp-main">
          <HealthIndicator audience="citizen" />
          <VictimMode />
        </main>
      </div>
    </CompanionSourceContext.Provider>
  )
}

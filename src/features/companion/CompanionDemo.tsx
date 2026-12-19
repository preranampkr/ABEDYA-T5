import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, HardHat, RotateCcw, Siren } from 'lucide-react'
import { createDemoSource, resetDemo } from './demoSource'
import { CompanionSourceContext } from './source'
import HealthIndicator from './HealthIndicator'
import VictimMode from './VictimMode'
import HelperMode from './HelperMode'
import './companion.css'

/**
 * /companion/practice/victim and /companion/practice/responder: the simulated
 * walkthrough, no sign-in. The
 * screens are the same ones the live companion uses, fed by the in-browser demo
 * source, which makes no network calls and touches no ABHEDYA record.
 */
export default function CompanionDemo({ mode }: { mode: 'victim' | 'responder' }) {
  const source = useMemo(() => createDemoSource(), [])
  const restart = () => { resetDemo(); window.location.reload() }
  const responder = mode === 'responder'
  return (
    <CompanionSourceContext.Provider value={source}>
      <div className="cmp-app">
        <header className="cmp-header">
          <p className="cmp-brand">
            {responder ? <HardHat size={20} aria-hidden="true" /> : <Siren size={20} aria-hidden="true" />}
            <strong>ABHEDYA Companion</strong> <span>{responder ? 'Responder' : 'Victim'} · Practice (simulated)</span>
          </p>
          <nav className="cmp-nav">
            <Link to="/companion"><ArrowLeft size={16} aria-hidden="true" /> Switch</Link>
            <button type="button" className="cmp-btn cmp-btn-quiet" onClick={restart}><RotateCcw size={16} aria-hidden="true" /> Restart demo</button>
          </nav>
        </header>
        <main className="cmp-main">
          <HealthIndicator audience={responder ? 'responder' : 'citizen'} />
          {responder ? <HelperMode isAdmin={false} /> : <VictimMode />}
        </main>
      </div>
    </CompanionSourceContext.Provider>
  )
}

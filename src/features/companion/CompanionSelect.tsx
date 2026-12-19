import { Link } from 'react-router-dom'
import { ArrowRight, FlaskConical, HardHat, LogIn, Siren } from 'lucide-react'
import './companion.css'

/**
 * /companion: choose the Victim or Responder demo. Public, no sign-in. Both demos
 * run on simulated data held in this browser; nothing reaches live operations.
 * Deliberately separate from the Command Centre: no shared navigation.
 */
export default function CompanionSelect() {
  return (
    <div className="cmp-app">
      <header className="cmp-header">
        <p className="cmp-brand"><Siren size={20} aria-hidden="true" /><strong>ABHEDYA Companion</strong></p>
      </header>
      <main className="cmp-main">
        <section className="cmp-select-intro">
          <h1>Who are you in this emergency?</h1>
          <p className="cmp-muted">Open the experience for a person who needs help, or for a responder in the field.</p>
          <p className="cmp-demo-note"><FlaskConical size={16} aria-hidden="true" /> Demo · simulated data. Nothing you enter leaves this browser or reaches responders.</p>
        </section>
        <div className="cmp-select-grid">
          <Link className="cmp-select-card is-victim" to="/companion/victim">
            <Siren size={28} aria-hidden="true" />
            <strong>I need help</strong>
            <span>Report an emergency, share your location and follow the response.</span>
            <em>Open Victim <ArrowRight size={16} aria-hidden="true" /></em>
          </Link>
          <Link className="cmp-select-card is-responder" to="/companion/responder">
            <HardHat size={28} aria-hidden="true" />
            <strong>I'm a field responder</strong>
            <span>See assigned incidents, report your status and update remaining supplies.</span>
            <em>Open Responder <ArrowRight size={16} aria-hidden="true" /></em>
          </Link>
        </div>
        <p className="cmp-muted cmp-select-live"><LogIn size={14} aria-hidden="true" /> Have an ABHEDYA account? <Link to="/companion/live">Sign in to the live companion</Link>.</p>
      </main>
    </div>
  )
}

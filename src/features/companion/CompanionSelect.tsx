import { Link } from 'react-router-dom'
import { ArrowRight, FlaskConical, HardHat, LogIn, Siren } from 'lucide-react'
import './companion.css'

/**
 * /companion: choose the Victim or Responder experience. Both are live: a victim
 * reports without registering; a responder signs in. The practice walkthrough is
 * separate and clearly simulated. No shared navigation with the Command Centre.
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
          <p className="cmp-muted">Report an emergency as someone who needs help, or sign in as a field responder.</p>
        </section>
        <div className="cmp-select-grid">
          <Link className="cmp-select-card is-victim" to="/companion/victim">
            <Siren size={28} aria-hidden="true" />
            <strong>I need help</strong>
            <span>Report an emergency without registering, share your location and follow the response. In immediate danger, also call 112.</span>
            <em>Report an emergency <ArrowRight size={16} aria-hidden="true" /></em>
          </Link>
          <Link className="cmp-select-card is-responder" to="/companion/responder">
            <HardHat size={28} aria-hidden="true" />
            <strong>I'm a field responder</strong>
            <span>Sign in to see your assignments, claim dispatched incidents and send field updates.</span>
            <em><LogIn size={16} aria-hidden="true" /> Sign in as responder</em>
          </Link>
        </div>
        <section className="cmp-select-practice" aria-label="Practice walkthrough">
          <p className="cmp-demo-note"><FlaskConical size={16} aria-hidden="true" /> Practice walkthrough: simulated data that stays in this browser and never reaches responders.</p>
          <Link to="/companion/practice/victim">Practice: victim <ArrowRight size={14} aria-hidden="true" /></Link>
          <Link to="/companion/practice/responder">Practice: responder <ArrowRight size={14} aria-hidden="true" /></Link>
          <Link to="/companion/practice/offline">Practice: no network at all <ArrowRight size={14} aria-hidden="true" /></Link>
        </section>
      </main>
    </div>
  )
}

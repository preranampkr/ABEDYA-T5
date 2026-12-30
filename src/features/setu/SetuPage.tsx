import { Link } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import SetuBoard from './SetuBoard'

/** /companion/practice/offline: SETU with four simulated phones. In the browser only; touches no ABHEDYA record. */
export default function SetuPage() {
  return (
    <div className="cmp-app">
      <header className="cmp-header">
        <p className="cmp-brand"><strong>ABHEDYA SETU</strong> <span>Practice (simulated)</span></p>
        <nav className="cmp-nav"><Link to="/companion"><ArrowLeft size={16} aria-hidden="true" /> Back</Link></nav>
      </header>
      <main className="cmp-main"><SetuBoard /></main>
    </div>
  )
}

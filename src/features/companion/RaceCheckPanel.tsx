import { useEffect, useState } from 'react'
import { CircleCheck, CircleX, FlaskConical, Play } from 'lucide-react'
import { companion, raceTransport } from './api'
import { runRaceCheck, type RaceReport } from './raceCheck'

/**
 * Dev/demo only. Shown to administrators when the server enables the race check
 * (ABHEDYA_ENABLE_RACE_CHECK=simulation). Runs in its own simulation run.
 */
export default function RaceCheckPanel() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [running, setRunning] = useState(false)
  const [report, setReport] = useState<RaceReport | null>(null)
  useEffect(() => { void companion.raceEnabled().then(setEnabled).catch(() => setEnabled(false)) }, [])

  if (!enabled) return null
  const run = async () => {
    setRunning(true); setReport(null)
    try { setReport(await runRaceCheck(raceTransport, { concurrency: 8 })) } finally { setRunning(false) }
  }

  return (
    <section className="cmp-card cmp-race" aria-labelledby="cmp-race-h">
      <h2 id="cmp-race-h"><FlaskConical size={18} aria-hidden="true" /> Race &amp; dedup check <span className="cmp-tag is-sim">Simulation only</span></h2>
      <p className="cmp-muted">Fires concurrent duplicate reports, competing dispatches and supply updates at the real API inside a new simulation run, then ends the run. Live records and counts are not touched.</p>
      <button type="button" className="cmp-btn cmp-btn-primary" disabled={running} onClick={() => void run()}><Play size={16} aria-hidden="true" /> {running ? 'Running…' : 'Run Race & Dedup Check'}</button>
      {report && (
        <div aria-live="polite">
          <p className={report.passed ? 'cmp-ok' : 'cmp-error'}>
            {report.passed ? <CircleCheck size={16} aria-hidden="true" /> : <CircleX size={16} aria-hidden="true" />}
            {report.passed ? ' All checks passed' : ' Check failed'}{report.error ? `: ${report.error}` : ''} · run {report.runId ?? 'not started'}
          </p>
          {report.steps.map((s) => (
            <details key={s.id} className={`cmp-race-step is-${s.verdict}`} open={s.verdict === 'fail'}>
              <summary>{s.verdict === 'pass' ? <CircleCheck size={16} aria-hidden="true" /> : <CircleX size={16} aria-hidden="true" />} <strong>{s.verdict.toUpperCase()}</strong> {s.title}<span className="cmp-muted"> {s.finding}</span></summary>
              <p className="cmp-muted">Expected: {s.expectation}</p>
              <table className="cmp-table">
                <thead><tr><th>Attempt</th><th>HTTP</th><th>Code</th><th>Replayed</th><th>Result</th><th>ms</th></tr></thead>
                <tbody>{s.attempts.map((a, i) => (
                  <tr key={i}><td>{a.label}</td><td>{a.status}</td><td>{a.code ?? '—'}</td><td>{a.replayed === null ? '—' : a.replayed ? 'yes' : 'no'}</td><td>{a.ref ?? '—'}</td><td>{a.ms}</td></tr>
                ))}</tbody>
              </table>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}

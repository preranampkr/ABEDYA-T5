import { useEffect, useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import type { CalibrationDataset, CalibrationReport, ThresholdProposal } from '../model'
import { Age, Panel } from '../ui'

const BAND_WORD: Record<string, string> = { link: 'Strong match', review: 'Likely duplicate', possibly_related: 'Possibly related', distinct: 'Different' }
const GUARD_WORD: Record<string, string> = {
  link_min_score: 'minimum score to join on its own',
  link_min_non_text: 'minimum evidence besides the words',
  link_max_km: 'maximum distance to join on its own (km)',
}

function Groups({ data, kind }: { data: CalibrationDataset; kind: 'band' | 'pattern' }) {
  const rows = data.groups.filter((g) => g.kind === kind)
  if (rows.length === 0) return null
  return (
    <table className="ops-table ops-table-compact ops-table-stack">
      <caption className="ops-small">{kind === 'band' ? 'By what NIRIKSHA said' : 'By what NIRIKSHA saw (place, people, details)'}</caption>
      <thead><tr><th scope="col">{kind === 'band' ? 'NIRIKSHA said' : 'Pattern'}</th><th scope="col">Decisions</th><th scope="col">Officers said same</th></tr></thead>
      <tbody>
        {rows.map((g) => (
          <tr key={g.group}>
            <th scope="row">{kind === 'band' ? BAND_WORD[g.group] ?? g.group : g.group}</th>
            <td data-label="Decisions">{g.decisions}</td>
            <td data-label="Officers said same">{g.rate !== null ? `${g.confirmedSame} (${Math.round(g.rate * 100)}%)` : <span className="ops-muted">{g.confirmedSame} · {g.note}</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Proposal({ p }: { p: ThresholdProposal }) {
  if (p.status !== 'proposal' || !p.proposal) return <p className="ops-muted">{p.message}</p>
  const { guard, from, to, sameJoined, wrongJoins } = p.proposal
  return (
    <div className="ops-card">
      <p><strong>Proposal:</strong> change the {GUARD_WORD[guard] ?? guard} from {from} to {to}.</p>
      <p>Replayed on {p.liveDecisions} officer decisions: {sameJoined} confirmed duplicates would join on their own (today {p.now?.sameJoined ?? '?'}), and {wrongJoins} pairs officers called different would join (today {p.now?.wrongJoins ?? '?'}).</p>
      <p className="ops-muted ops-small">{p.message} Nothing has changed.</p>
    </div>
  )
}

/** NIRIKSHA Phase 3: how officers decided, so people can see where the rules and the officers disagree. */
export function OfficerDecisionsPanel() {
  const { role, loadedAt } = useOps()
  const [report, setReport] = useState<CalibrationReport | null>(null)
  const [proposal, setProposal] = useState<ThresholdProposal | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    ops.calibrationReport()
      .then((r) => { if (live) { setReport(r); setError(null) } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load') })
    if (role === 'admin') {
      ops.thresholdProposal()
        .then((p) => { if (live) setProposal(p) })
        .catch(() => { if (live) setProposal(null) })
    }
    return () => { live = false }
  }, [role, loadedAt])

  const d = report?.live
  const others = report ? report.test_fixture.decisions + report.simulation.decisions : 0
  return (
    <Panel title="What officers decided" subtitle="Every confirm, reject and unlink is kept as an example of what NIRIKSHA got right or wrong. Information only: thresholds change only when an administrator applies one, with a reason."
      loading={report === null && error === null} error={error}>
      {d && (
        <div className="ops-stack">
          <p>
            {d.decisions === 0 ? 'No officer decisions on live reports yet.' : `${d.decisions} decisions on live reports: ${d.same} the same emergency, ${d.different} different.`}
            {others > 0 && <span className="ops-muted"> {others} more on test or simulated reports, counted separately and never used for proposals.</span>}
          </p>
          <Groups data={d} kind="band" />
          <Groups data={d} kind="pattern" />
          {d.wrongAutoJoins.length > 0 && (
            <details className="ops-details">
              <summary>{d.wrongAutoJoins.length} automatic join{d.wrongAutoJoins.length === 1 ? '' : 's'} an officer undid</summary>
              <ul className="ops-list ops-list-compact">
                {d.wrongAutoJoins.map((w) => (
                  <li key={`${w.reportId}-${w.incidentId}`}>
                    <code>{w.reportId}</code> was joined to <code>{w.otherReportId}</code>
                    {w.distanceKm != null && <> ({w.distanceKm} km apart, score {w.score ?? '?'})</>}; undone <Age at={w.decidedAt} />{w.by ? ` by ${w.by}` : ''}.
                    {w.snapshot === 'backfill_recomputed' && <span className="ops-muted"> Evidence recomputed later, not as it was then.</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {role === 'admin' && proposal && <Proposal p={proposal} />}
          <p className="ops-muted ops-small">{report?.note}</p>
        </div>
      )}
    </Panel>
  )
}

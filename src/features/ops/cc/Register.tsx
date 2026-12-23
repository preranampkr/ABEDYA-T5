import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { actionPhrase } from '../identity'
import { ageLabel } from '../model'
import type { RegisterRow, UngroupedRow } from './model'
import { Mark, PriorityMark, SectionHead } from './parts'
import { clock, minutesLabel, PRIORITY_WORD } from './format'

type Filter = 'all' | 'decision' | 'critical' | 'uncovered'
const FILTERS: Array<[Filter, string, (r: RegisterRow) => boolean]> = [
  ['all', 'All', () => true],
  ['decision', 'Awaiting person', (r) => r.coverage.kind === 'decision' || r.pendingMatches > 0],
  ['critical', 'Critical', (r) => r.priority === 'critical'],
  ['uncovered', 'No team', (r) => r.coverage.kind === 'uncovered' || r.coverage.kind === 'blocked'],
]

function Coverage({ row }: { row: RegisterRow }) {
  const c = row.coverage
  if (c.kind === 'decision') return <Mark tone="wait" title={actionPhrase(c.action)}>Awaiting person · {minutesLabel(c.minutes)}</Mark>
  if (c.kind === 'covered') return <Mark tone="ok">{c.unit} · {c.stage}</Mark>
  if (c.kind === 'blocked') return <Mark tone="bad">{c.unit} · blocked</Mark>
  if (c.kind === 'closed') return <Mark>Closed</Mark>
  return <Mark tone={row.priority === 'critical' || row.priority === 'high' ? 'bad' : 'plain'}>No team</Mark>
}

/**
 * 01: the incident register. A dense list, triaged (decisions first, then urgent incidents with
 * no team). Arrow keys move the selection; the selection drives the whole workspace.
 */
export default function Register({ rows, ungrouped, selectedId, selectedReportId, onSelect, onSelectReport, loading, error, now, hidden }: {
  rows: RegisterRow[]
  ungrouped: UngroupedRow[]
  selectedId: string | null
  selectedReportId: string | null
  onSelect: (id: string | null) => void
  onSelectReport: (id: string | null) => void
  loading: boolean
  error: string | undefined
  now: number
  hidden: number
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const refs = useRef(new Map<string, HTMLButtonElement>())
  const visible = useMemo(() => rows.filter(FILTERS.find(([f]) => f === filter)![2]), [rows, filter])
  const unlocated = rows.filter((r) => !r.located).length
  const loose = filter === 'all' ? ungrouped : filter === 'decision' ? ungrouped.filter((u) => u.decisions.length > 0) : []
  const count = (key: Filter, test: (r: RegisterRow) => boolean) =>
    rows.filter(test).length + (key === 'all' ? ungrouped.length : key === 'decision' ? ungrouped.filter((u) => u.decisions.length > 0).length : 0)

  const onKey = (e: KeyboardEvent<HTMLOListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Escape') return
    e.preventDefault()
    if (e.key === 'Escape') { onSelect(null); return }
    const index = visible.findIndex((r) => r.id === selectedId)
    const next = visible[Math.min(visible.length - 1, Math.max(0, index + (e.key === 'ArrowDown' ? 1 : -1)))]
    if (next) { onSelect(next.id); refs.current.get(next.id)?.focus() }
  }

  return (
    <section className="cx-panel cx-register" aria-labelledby="cx-register-title">
      <SectionHead no="01" title="Incident register" id="cx-register-title" aside={loading ? '…' : `${String(rows.length).padStart(2, '0')} inc${ungrouped.length ? ` · ${String(ungrouped.length).padStart(2, '0')} rpt` : ''}`} />
      <div className="cx-filters" role="group" aria-label="Filter incidents">
        {FILTERS.map(([key, label, test]) => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {label} <span>{String(count(key, test)).padStart(2, '0')}</span>
          </button>
        ))}
      </div>
      {error && (rows.length > 0
        ? <p className="cx-state is-stale" role="status">Not refreshed · showing the last incidents received</p>
        : <p className="cx-state is-bad" role="alert">Incidents could not be loaded: {error}</p>)}
      <ol className="cx-reg-list" aria-label="Open incidents, most urgent first. Arrow keys move the selection." onKeyDown={onKey}>
        {loading && rows.length === 0 && Array.from({ length: 5 }, (_, i) => <li key={i} className="cx-skeleton" aria-hidden="true" />)}
        {visible.map((r) => (
          <li key={r.id}>
            <button type="button" ref={(el) => { if (el) refs.current.set(r.id, el); else refs.current.delete(r.id) }}
              className={`cx-reg-row is-${r.priority ?? 'none'} ${r.id === selectedId ? 'is-selected' : ''} ${r.coverage.kind === 'decision' ? 'is-held' : ''}`}
              aria-pressed={r.id === selectedId} onClick={() => onSelect(r.id === selectedId ? null : r.id)}>
              <span className="cx-reg-top">
                <PriorityMark priority={r.priority} />
                <span className="cx-id">{r.id}</span>
                <span className={`cx-pword is-${r.priority ?? 'none'}`}>{r.priority ? PRIORITY_WORD[r.priority] : 'UNASSESSED'}</span>
                <time className="cx-reg-time" dateTime={r.updatedAt} title={`Last activity ${new Date(r.updatedAt).toLocaleString()}`}>{clock(r.updatedAt, false)} · {ageLabel(r.updatedAt, now)}</time>
              </span>
              <span className="cx-reg-title">{r.title}</span>
              <span className="cx-reg-place">{r.place}{r.category ? ` · ${r.category.replace(/_/g, ' ')}` : ''}</span>
              <span className="cx-reg-marks">
                <Coverage row={r} />
                <Mark title="Reports grouped into this incident">{r.reports} rpt</Mark>
                {r.pendingMatches > 0 && <Mark tone={r.contradicting ? 'bad' : 'wait'}>{r.contradicting ? 'Contradicting report' : `${r.pendingMatches} match to review`}</Mark>}
                {r.trapped !== null && r.trapped > 0 && <Mark tone="bad" title="As stated by reporters">{r.trapped} trapped</Mark>}
                {r.verified ? <Mark tone="ok">Verified</Mark> : <Mark tone="wait">Unverified</Mark>}
                {r.unverifiedIdentity && <Mark tone="wait" title="Sent without an account: identity not verified">Public · ID unverified</Mark>}
                {r.simulated && <Mark>Simulated</Mark>}
              </span>
            </button>
          </li>
        ))}
        {loose.length > 0 && <li className="cx-reg-group" aria-hidden="true">Not in an incident yet · NIRIKSHA</li>}
        {loose.map((u) => (
          <li key={u.report.id}>
            <button type="button" className={`cx-reg-row is-loose is-${u.report.urgency} ${u.report.id === selectedReportId ? 'is-selected' : ''} ${u.decisions.length ? 'is-held' : ''}`}
              aria-pressed={u.report.id === selectedReportId} onClick={() => onSelectReport(u.report.id === selectedReportId ? null : u.report.id)}>
              <span className="cx-reg-top">
                <PriorityMark priority={null} />
                <span className="cx-id">{u.report.id}</span>
                <span className="cx-pword" title={`Reported urgency: ${u.report.urgency}`}>RPT · {u.report.urgency.toUpperCase()}</span>
                <time className="cx-reg-time" dateTime={u.report.createdAt}>{clock(u.report.createdAt, false)} · {ageLabel(u.report.createdAt, now)}</time>
              </span>
              <span className="cx-reg-title">{u.report.summary}</span>
              <span className="cx-reg-place">{[u.report.locality, u.report.district].filter(Boolean).join(', ') || 'Location not reported'} · {u.report.category.replace(/_/g, ' ')}</span>
              <span className="cx-reg-marks">
                {u.decisions.length > 0 ? <Mark tone="wait">Awaiting person · {minutesLabel(u.minutes ?? 0)}</Mark> : <Mark>Not grouped</Mark>}
                {u.report.verification === 'verified' ? <Mark tone="ok">Verified</Mark> : <Mark tone="wait">Unverified</Mark>}
                {u.report.unverifiedIdentity && <Mark tone="wait">Public · ID unverified</Mark>}
                {u.report.dataset === 'simulation' && <Mark>Simulated</Mark>}
              </span>
            </button>
          </li>
        ))}
        {!loading && visible.length === 0 && loose.length === 0 && (
          <li className="cx-state">{rows.length === 0 ? 'No open incidents in this dataset.' : 'Nothing matches this filter.'}</li>
        )}
      </ol>
      <footer className="cx-foot">
        <span>{unlocated > 0 ? `${unlocated} without coordinates: listed, not mapped` : 'All open incidents mapped'}</span>
        {hidden > 0 && <span>{hidden} test records hidden</span>}
      </footer>
    </section>
  )
}

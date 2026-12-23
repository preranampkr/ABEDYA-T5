import { useCallback, useEffect, useState } from 'react'
import {
  Ban, CheckCheck, ClipboardList, FileSearch, FlaskConical, Hand, Inbox, LifeBuoy, MapPin, Navigation, Package, RefreshCw, Save, ShieldAlert, Truck, Users,
} from 'lucide-react'
import type { Assignment, DatasetMode, FieldStatus, IncidentEvidence } from './api'
import { SUPPLY_ITEMS, type SupplyItem } from './supplies'
import { CompanionError } from './errors'
import { useCompanionSource } from './source'
import { OutboxPanel } from './OutboxPanel'
import { isOffline, useOutbox } from './useOutbox'

// The last assignments seen, so a responder who loses signal still sees where to go.
const ASSIGNMENTS_CACHE = 'abhedya.companion.assignments.v1'
const cacheAssignments = (mode: DatasetMode, items: Assignment[]) => {
  try { localStorage.setItem(`${ASSIGNMENTS_CACHE}:${mode}`, JSON.stringify({ at: new Date().toISOString(), items })) } catch { /* storage blocked */ }
}
const cachedAssignments = (mode: DatasetMode): { at: string; items: Assignment[] } | null => {
  try { return JSON.parse(localStorage.getItem(`${ASSIGNMENTS_CACHE}:${mode}`) ?? 'null') } catch { return null }
}

const SUPPLY_LABEL: Record<SupplyItem, string> = {
  life_jackets: 'Life jackets', drinking_water_litres: 'Drinking water (L)', food_packets: 'Food packets',
  first_aid_kits: 'First-aid kits', fuel_litres: 'Fuel (L)', stretchers: 'Stretchers',
}
const FIELD_LABEL: Record<string, string> = { en_route: 'En route', on_scene: 'On scene', rescued: 'Rescued', blocked: 'Blocked', supplies: 'Supplies updated' }
const STAGE_LABEL: Record<string, string> = {
  pending_dispatch: 'Awaiting dispatch', dispatched: 'Dispatched', en_route: 'En route', on_scene: 'On scene',
  operation_underway: 'Operation underway', resolved: 'Resolved', cancelled: 'Cancelled',
}

/** Explains a refusal in field terms; the server's code decides, never the client. */
function explain(e: unknown): string {
  if (!(e instanceof CompanionError)) return e instanceof Error ? e.message : 'The update failed. Try again; it will not be applied twice.'
  switch (e.code) {
    case 'stale_order': return 'This dispatch was changed by someone else (reassigned or closed). The list has been refreshed; check before updating again.'
    case 'stale_supplies': return 'Someone updated these supplies first. The current counts are now shown; re-enter your change.'
    case 'no_active_dispatch': return 'This incident has no active dispatch any more.'
    case 'not_assigned': return 'You are not assigned to this incident.'
    case 'dataset_mismatch': return 'This record belongs to a different dataset (test or simulation) than this screen.'
    case 'idempotency_key_reused': return 'This update changed while it was being sent. Check it and send again.'
    default: return e.message
  }
}

export default function HelperMode({ isAdmin }: { isAdmin: boolean }) {
  const companion = useCompanionSource()
  const [mode, setMode] = useState<DatasetMode>('live_demo')
  const [items, setItems] = useState<Assignment[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [staleSince, setStaleSince] = useState<string | null>(null)
  const box = useOutbox(companion)
  const load = useCallback(async () => {
    try {
      const fresh = await companion.assignments(mode)
      setItems(fresh); setError(null); setStaleSince(null)
      if (companion.kind === 'live') cacheAssignments(mode, fresh)
    } catch (e) {
      const cached = companion.kind === 'live' ? cachedAssignments(mode) : null
      if (cached) { setItems((now) => now ?? cached.items); setStaleSince((s) => s ?? cached.at); setError(null) }
      else setError(e instanceof Error ? e.message : 'Could not load assignments')
    }
  }, [mode, companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), companion.pollMs)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load, companion.pollMs])

  return (
    <div className="cmp-stack">
      <OutboxPanel box={box} kind="field_update" />
      {staleSince && <p className="cmp-note">No connection: showing assignments as of {new Date(staleSince).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. They may have changed.</p>}
      <div className="cmp-toolbar">
        <h2><ClipboardList size={18} aria-hidden="true" /> {isAdmin ? 'Active dispatches' : 'Your assigned incidents'}</h2>
        {isAdmin && (
          <label className="cmp-mode">
            <span>Dataset</span>
            <select value={mode} onChange={(e) => { setItems(null); setMode(e.target.value as DatasetMode) }}>
              <option value="live_demo">Live</option>
              <option value="replay">Simulation</option>
              <option value="qa">QA (includes test fixtures)</option>
            </select>
          </label>
        )}
        <button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => void load()}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>
      </div>
      {mode !== 'live_demo' && <p className="cmp-sim-banner"><FlaskConical size={16} aria-hidden="true" /> Showing {mode === 'replay' ? 'simulation' : 'QA'} records. Nothing here is a real emergency.</p>}
      {error && <p className="cmp-error" role="alert">{error}</p>}
      {items === null && !error && <p className="cmp-muted" role="status">Loading…</p>}
      {items?.length === 0 && <p className="cmp-card cmp-muted">{isAdmin ? 'No active dispatches in this dataset.' : 'Nothing is assigned to you right now. New assignments appear here automatically.'}</p>}
      {items?.map((a) => <AssignmentCard key={a.reportId} a={a} mode={mode} onChanged={load} />)}
      {companion.kind === 'live' && <AvailableIncidents mode={mode} isAdmin={isAdmin} onClaimed={load} />}
    </div>
  )
}

/**
 * Dispatched incidents that no responder holds yet. Claiming is atomic on the server:
 * if two responders press Claim together, one gets it and the other is told.
 */
function AvailableIncidents({ mode, isAdmin, onClaimed }: { mode: DatasetMode; isAdmin: boolean; onClaimed: () => Promise<void> }) {
  const companion = useCompanionSource()
  const [items, setItems] = useState<Assignment[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const load = useCallback(async () => {
    try { setItems(await companion.openIncidents(mode)); setError(null) } catch (e) { setError(e instanceof Error ? e.message : 'Could not load available incidents') }
  }, [mode, companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), companion.pollMs)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load, companion.pollMs])

  const claim = async (a: Assignment) => {
    setBusy(a.reportId); setNotice(null); setError(null)
    try {
      const r = await companion.claim(a.reportId, mode)
      setNotice(r.alreadyYours ? `${a.reportId} was already yours.` : `You now hold ${a.reportId}. It is listed under your assigned incidents.`)
      await Promise.all([onClaimed(), load()])
    } catch (e) {
      setError(e instanceof CompanionError && e.code === 'already_claimed'
        ? `${e.message}${(e.details as { claimedBy?: string } | null)?.claimedBy ? ` (${(e.details as { claimedBy?: string }).claimedBy})` : ''}`
        : e instanceof Error ? e.message : 'The claim could not be sent.')
      await load()
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="cmp-stack" aria-labelledby="cmp-available">
      <h2 id="cmp-available" className="cmp-subhead"><Inbox size={18} aria-hidden="true" /> Available incidents</h2>
      <p className="cmp-muted">Dispatched by the Command Centre and not yet held by a responder.{isAdmin ? ' Administrators approve dispatches; responders claim them.' : ''}</p>
      {notice && <p className="cmp-ok" role="status">{notice}</p>}
      {error && <p className="cmp-error" role="alert">{error}</p>}
      {items === null && !error && <p className="cmp-muted" role="status">Loading…</p>}
      {items?.length === 0 && <p className="cmp-card cmp-muted">No open incidents right now. This list refreshes automatically.</p>}
      {items?.map((a) => (
        <article key={a.reportId} className={`cmp-card cmp-assignment ${a.simulated ? 'is-sim' : ''}`}>
          <header>
            <p className="cmp-tags">
              <span className={`cmp-tag is-${a.urgency}`}>{a.urgency}</span>
              {a.simulated && <span className="cmp-tag is-sim"><FlaskConical size={12} aria-hidden="true" /> Simulated</span>}
              <span className="cmp-muted">{a.reportId}</span>
            </p>
            <h3>{a.summary}</h3>
            <p className="cmp-muted"><MapPin size={14} aria-hidden="true" /> {a.locality}, {a.taluk}
              {a.peopleTrapped ? <> · <Users size={14} aria-hidden="true" /> {a.peopleTrapped} trapped</> : null}</p>
          </header>
          {a.order && (
            <dl className="cmp-facts">
              <div><dt>Dispatch</dt><dd>{a.order.id} · {STAGE_LABEL[a.order.status] ?? a.order.status} · {a.order.priority} priority</dd></div>
              {a.unit && <div><dt>Unit</dt><dd>{a.unit.name} ({a.unit.agency})</dd></div>}
              {a.order.missionBrief && <div><dt>Brief</dt><dd>{a.order.missionBrief}</dd></div>}
            </dl>
          )}
          {!isAdmin && (
            <button type="button" className="cmp-btn cmp-btn-primary" disabled={busy !== null} onClick={() => void claim(a)}>
              <Hand size={16} aria-hidden="true" /> {busy === a.reportId ? 'Claiming…' : 'Claim this incident'}
            </button>
          )}
        </article>
      ))}
    </section>
  )
}

function AssignmentCard({ a, mode, onChanged }: { a: Assignment; mode: DatasetMode; onChanged: () => Promise<void> }) {
  const companion = useCompanionSource()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [note, setNote] = useState('')
  const [rescued, setRescued] = useState('')
  const closed = !a.order || ['resolved', 'cancelled'].includes(a.order.status)
  const box = useOutbox(companion)

  const send = async (status: FieldStatus) => {
    if (!a.order) return
    if (status === 'blocked' && note.trim().length < 3) { setMessage({ kind: 'error', text: 'Say what is blocking the team (at least a few words).' }); return }
    if (status === 'rescued' && rescued === '') { setMessage({ kind: 'error', text: 'Enter how many people were rescued (0 if none).' }); return }
    const update = {
      incidentId: a.reportId, expectedOrderId: a.order.id, status, datasetMode: mode,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(status === 'rescued' ? { rescuedCount: Number(rescued) } : {}),
    }
    // No signal: saved on the phone and sent in order later, with the key of this attempt.
    const keep = () => {
      if (!box.available || !companion.prepare) return false
      box.queue(companion.prepare('field_update', update), `${FIELD_LABEL[status]} · ${a.summary.slice(0, 60)}`)
      setMessage({ kind: 'error', text: `No connection: "${FIELD_LABEL[status]}" is saved on this phone and NOT SENT YET. It goes automatically when there is signal.` })
      setNote(''); setRescued('')
      return true
    }
    if (isOffline() && keep()) return
    setBusy(true); setMessage(null)
    try {
      const r = await companion.fieldUpdate(update)
      setMessage({ kind: 'ok', text: `${FIELD_LABEL[status]} recorded${r.replayed ? ' (already received; not applied twice)' : ''}. Dispatch is now ${STAGE_LABEL[r.order.status] ?? r.order.status}; unit ${r.unitStatus}.` })
      setNote(''); setRescued('')
    } catch (e) {
      if (e instanceof CompanionError && e.code === 'network_error' && keep()) return
      setMessage({ kind: 'error', text: explain(e) })
    } finally {
      setBusy(false)
      await onChanged()
    }
  }

  return (
    <article className={`cmp-card cmp-assignment ${a.simulated ? 'is-sim' : ''}`}>
      <header>
        <p className="cmp-tags">
          <span className={`cmp-tag is-${a.urgency}`}>{a.urgency}</span>
          {a.simulated && <span className="cmp-tag is-sim"><FlaskConical size={12} aria-hidden="true" /> Simulated</span>}
          <span className="cmp-muted">{a.reportId}{a.incidentId && a.incidentId !== a.reportId ? ` · incident ${a.incidentId}` : ''}</span>
        </p>
        <h3>{a.summary}</h3>
        <p className="cmp-muted"><MapPin size={14} aria-hidden="true" /> {a.locality}, {a.taluk}
          {a.peopleTrapped ? <> · <Users size={14} aria-hidden="true" /> {a.peopleTrapped} trapped</> : null}
          {a.latitude !== null && a.longitude !== null && (
            <> · <a href={`https://www.openstreetmap.org/?mlat=${a.latitude}&mlon=${a.longitude}#map=16/${a.latitude}/${a.longitude}`} target="_blank" rel="noreferrer">Open map</a></>
          )}
        </p>
      </header>

      {a.order ? (
        <dl className="cmp-facts">
          <div><dt>Dispatch</dt><dd>{a.order.id} · {STAGE_LABEL[a.order.status] ?? a.order.status}</dd></div>
          {a.unit && <div><dt>Unit</dt><dd>{a.unit.name} ({a.unit.agency}) · {a.unit.status}</dd></div>}
          {a.field && <div><dt>Last field report</dt><dd className={a.field.status === 'blocked' ? 'cmp-warn' : ''}>{FIELD_LABEL[a.field.status] ?? a.field.status}{a.field.note ? `: ${a.field.note}` : ''} · {a.field.by}, {new Date(a.field.at).toLocaleTimeString()}</dd></div>}
          {a.order.missionBrief && <div><dt>Brief</dt><dd>{a.order.missionBrief}</dd></div>}
        </dl>
      ) : <p className="cmp-muted">Assigned to you, but no unit has been dispatched yet. Field updates open once a dispatch is approved.</p>}

      {!closed && (
        <div className="cmp-actions">
          <label className="cmp-field"><span>Note <small>(required for Blocked)</small></span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder="e.g. Bridge at Kota under water, taking the coastal road" />
          </label>
          <div className="cmp-status-buttons">
            <button type="button" className="cmp-btn" disabled={busy} onClick={() => void send('en_route')}><Truck size={16} aria-hidden="true" /> En route</button>
            <button type="button" className="cmp-btn" disabled={busy} onClick={() => void send('on_scene')}><Navigation size={16} aria-hidden="true" /> On scene</button>
            <button type="button" className="cmp-btn cmp-btn-warn" disabled={busy} onClick={() => void send('blocked')}><Ban size={16} aria-hidden="true" /> Blocked</button>
          </div>
          <div className="cmp-rescue">
            <label className="cmp-field cmp-field-short"><span>People rescued</span>
              <input type="number" min={0} max={1000} inputMode="numeric" value={rescued} onChange={(e) => setRescued(e.target.value)} />
            </label>
            <button type="button" className="cmp-btn cmp-btn-primary" disabled={busy} onClick={() => void send('rescued')}><LifeBuoy size={16} aria-hidden="true" /> Rescued: close dispatch</button>
          </div>
        </div>
      )}
      {message && <p className={message.kind === 'ok' ? 'cmp-ok' : 'cmp-error'} role={message.kind === 'ok' ? 'status' : 'alert'}>{message.kind === 'ok' && <CheckCheck size={14} aria-hidden="true" />} {message.text}</p>}

      <EvidencePanel reportId={a.reportId} mode={mode} />
      {a.order && a.unit && !closed && <SuppliesEditor a={a} mode={mode} onChanged={onChanged} />}
    </article>
  )
}

const VERIFICATION_LABEL: Record<string, string> = { verified: 'Verified by staff', unverified: 'Not verified yet', rejected: 'Rejected by staff' }

/** Read-only: what is verified, confirmed, disputed and unknown. Loads when opened. */
function EvidencePanel({ reportId, mode }: { reportId: string; mode: DatasetMode }) {
  const companion = useCompanionSource()
  const [state, setState] = useState<{ kind: 'idle' | 'loading' } | { kind: 'ok'; e: IncidentEvidence } | { kind: 'error'; text: string }>({ kind: 'idle' })
  if (!companion.evidence) return null
  const load = async () => {
    setState({ kind: 'loading' })
    try { setState({ kind: 'ok', e: await companion.evidence!(reportId, mode) }) }
    catch (error) { setState({ kind: 'error', text: error instanceof CompanionError ? error.message : 'Could not load the evidence.' }) }
  }
  const e = state.kind === 'ok' ? state.e : null
  return (
    <details className="cmp-supplies cmp-evidence" onToggle={(ev) => { if ((ev.target as HTMLDetailsElement).open && state.kind === 'idle') void load() }}>
      <summary><FileSearch size={16} aria-hidden="true" /> What we know {e && e.checks.length > 0 && <span className="cmp-tag is-high"><ShieldAlert size={12} aria-hidden="true" /> {e.checks.length} to check</span>}</summary>
      {state.kind === 'loading' && <p className="cmp-muted">Loading…</p>}
      {state.kind === 'error' && <p className="cmp-error" role="alert">{state.text}</p>}
      {e && (
        <div className="cmp-evidence-body">
          <p className="cmp-tags">
            <span className={`cmp-tag ${e.report.verification === 'verified' ? 'is-ok' : 'is-high'}`}>{VERIFICATION_LABEL[e.report.verification] ?? e.report.verification}</span>
            {e.report.identityUnverified && <span className="cmp-tag is-high">Reporter identity unverified</span>}
          </p>
          <dl className="cmp-facts">
            <div><dt>Reported</dt><dd>{e.report.peopleTrapped ?? 'unknown'} trapped · {e.report.injured ?? 'unknown'} injured · {e.report.vulnerable ?? 'unknown'} vulnerable{e.report.needs.length ? ` · needs: ${e.report.needs.join(', ')}` : ''}</dd></div>
            {e.assessment && <div><dt>TATPAR priority</dt><dd>{e.assessment.priority} ({e.assessment.score}/100, confidence {Math.round(e.assessment.confidence * 100)}%){e.assessment.reviewRequired ? ' · a person is asked to check it' : ''}</dd></div>}
            {e.picture && <div><dt>NIRIKSHA</dt><dd>{e.picture.summary} ({e.picture.reportCount} report{e.picture.reportCount === 1 ? '' : 's'} from {e.picture.reporterCount} reporter{e.picture.reporterCount === 1 ? '' : 's'})</dd></div>}
          </dl>
          {e.checks.length > 0 && <><h4>Check on arrival</h4><ul className="cmp-evidence-list is-warn">{e.checks.map((c) => <li key={c}>{c}</li>)}</ul></>}
          {e.picture && e.picture.confirmed.length > 0 && <><h4>Confirmed by more than one reporter</h4><ul className="cmp-evidence-list">{e.picture.confirmed.map((c) => <li key={c}>{c}</li>)}</ul></>}
          {e.picture && e.picture.unknown.length > 0 && <><h4>Not known</h4><ul className="cmp-evidence-list">{e.picture.unknown.map((c) => <li key={c}>{c}</li>)}</ul></>}
          <p className="cmp-muted">Read-only. Reporter contact details are not shown here. <button type="button" className="cmp-link" onClick={() => void load()}>Refresh</button></p>
        </div>
      )}
    </details>
  )
}

function SuppliesEditor({ a, mode, onChanged }: { a: Assignment; mode: DatasetMode; onChanged: () => Promise<void> }) {
  const companion = useCompanionSource()
  const version = a.supplies?.version ?? 0
  const current = a.supplies?.items ?? {}
  const [draft, setDraft] = useState<Partial<Record<SupplyItem, string>>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const changed = Object.entries(draft).filter(([k, v]) => v !== '' && v !== undefined && Number(v) !== current[k as SupplyItem])

  const save = async () => {
    if (!a.order || changed.length === 0) return
    setBusy(true); setMessage(null)
    try {
      const r = await companion.fieldUpdate({
        incidentId: a.reportId, expectedOrderId: a.order.id, status: null, datasetMode: mode,
        supplies: Object.fromEntries(changed.map(([k, v]) => [k, Number(v)])), expectedSuppliesVersion: version,
      })
      setMessage({ kind: 'ok', text: `Supplies saved (version ${r.supplies?.version ?? '?'})${r.replayed ? ', already received' : ''}.` })
      setDraft({})
    } catch (e) {
      setMessage({ kind: 'error', text: explain(e) })
      if (e instanceof CompanionError && e.code === 'stale_supplies') setDraft({})
    } finally {
      setBusy(false)
      await onChanged()
    }
  }

  return (
    <details className="cmp-supplies">
      <summary><Package size={16} aria-hidden="true" /> Remaining supplies on {a.unit?.name} <span className="cmp-muted">v{version}{a.supplies?.updatedAt ? `, updated ${new Date(a.supplies.updatedAt).toLocaleTimeString()}` : ', never reported'}</span></summary>
      <div className="cmp-supply-grid">
        {SUPPLY_ITEMS.map((item) => (
          <label key={item} className="cmp-field">
            <span>{SUPPLY_LABEL[item]} <small>now {current[item] ?? 'not reported'}</small></span>
            <input type="number" min={0} max={100000} inputMode="numeric" value={draft[item] ?? ''} placeholder={current[item] !== undefined ? String(current[item]) : '—'}
              onChange={(e) => setDraft({ ...draft, [item]: e.target.value })} />
          </label>
        ))}
      </div>
      <button type="button" className="cmp-btn" disabled={busy || changed.length === 0} onClick={() => void save()}><Save size={16} aria-hidden="true" /> Save {changed.length || ''} change{changed.length === 1 ? '' : 's'}</button>
      {message && <p className={message.kind === 'ok' ? 'cmp-ok' : 'cmp-error'} role={message.kind === 'ok' ? 'status' : 'alert'}>{message.text}</p>}
    </details>
  )
}

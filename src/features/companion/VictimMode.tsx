import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  Ambulance, BadgeCheck, Camera, CircleCheck, CloudRain, Construction, Droplets, Home, LifeBuoy, LocateFixed,
  MapPin, Navigation, Send, ShieldAlert, Siren, Truck, Users, Utensils, Waves, Wind,
} from 'lucide-react'
import { useAuth } from '../../app/AuthContext'
import type { AreaContext, Category, MyReport, Need, ReportDraft, Urgency } from './api'
import { CompanionError } from './errors'
import { useCompanionSource } from './source'
import { EmailAccessCard, NotificationsPanel, QuestionsPanel } from './CitizenInbox'
import { OutboxPanel } from './OutboxPanel'
import { isOffline, useOutbox } from './useOutbox'

const SEVERITY: Array<{ value: Urgency; label: string; hint: string }> = [
  { value: 'critical', label: 'Life in danger', hint: 'Someone is trapped, injured or in the water' },
  { value: 'high', label: 'Urgent', hint: 'Water rising, need help within hours' },
  { value: 'medium', label: 'Serious', hint: 'Damage or need, nobody in immediate danger' },
  { value: 'low', label: 'Information', hint: 'Letting responders know' },
]
const CATEGORY: Array<{ value: Category; label: string; icon: typeof Waves }> = [
  { value: 'flooding', label: 'Flooding', icon: Waves },
  { value: 'waterlogging', label: 'Waterlogging', icon: Droplets },
  { value: 'blocked_road', label: 'Road blocked', icon: Construction },
  { value: 'medical_assistance', label: 'Medical', icon: Ambulance },
  { value: 'shelter_required', label: 'Shelter', icon: Home },
  { value: 'food_water', label: 'Food / water', icon: Utensils },
]
const NEEDS: Array<{ value: Need; label: string; icon: typeof Waves }> = [
  { value: 'rescue', label: 'Rescue', icon: LifeBuoy },
  { value: 'medical', label: 'Medical', icon: Ambulance },
  { value: 'evacuation', label: 'Evacuation', icon: Truck },
  { value: 'shelter', label: 'Shelter', icon: Home },
  { value: 'food_water', label: 'Food / water', icon: Utensils },
]
const TALUKS = ['Udupi', 'Brahmavar', 'Kundapura', 'Karkala', 'Kaup', 'Byndoor', 'Hebri']

export default function VictimMode() {
  const companion = useCompanionSource()
  const demo = companion.kind === 'demo'
  // A public reporter is never prefilled from whoever is signed in to the main app on this browser.
  const { profile: signedIn } = useAuth()
  const profile = companion.audience === 'public' ? null : signedIn
  const [urgency, setUrgency] = useState<Urgency>('high')
  const [category, setCategory] = useState<Category>('flooding')
  const [needs, setNeeds] = useState<Need[]>(['rescue'])
  const [summary, setSummary] = useState('')
  const [details, setDetails] = useState('')
  const [trapped, setTrapped] = useState('')
  const [place, setPlace] = useState({ label: '', locality: '', taluk: 'Udupi', district: 'Udupi' })
  const [coords, setCoords] = useState<{ lat: number; lng: number; accuracy: number } | null>(null)
  const [locating, setLocating] = useState<string | null>(null)
  const [name, setName] = useState(profile?.display_name ?? '')
  const [phone, setPhone] = useState(profile?.phone ?? '')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState<{ reportId: string; replayed: boolean; unverified: boolean } | null>(null)
  const [context, setContext] = useState<AreaContext | null>(null)
  const box = useOutbox(companion)
  // The outbox item this screen is waiting on; it turns into the normal "received" card once the server answers.
  const [queuedId, setQueuedId] = useState<string | null>(null)
  const queuedItem = queuedId ? box.items.find((i) => i.id === queuedId) ?? null : null
  const queuedSent = queuedId ? box.recentlySent.find((s) => s.id === queuedId) ?? null : null
  const queued = queuedId !== null && !queuedSent
  // Bumped after an email sign-in or sign-out so the lists reload for the new session.
  const [accessVersion, setAccessVersion] = useState(0)

  const locate = () => {
    if (!('geolocation' in navigator)) { setLocating('This device cannot share its location. Enter the place instead.'); return }
    setLocating('Finding your location…')
    navigator.geolocation.getCurrentPosition(
      (p) => { setCoords({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) }); setLocating(null) },
      () => setLocating('Location was not shared. Enter the place instead.'),
      { enableHighAccuracy: true, timeout: 15_000 },
    )
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    const draft: ReportDraft = {
      reportType: urgency === 'critical' ? 'sos' : 'incident',
      category, urgency, assistanceNeeds: needs,
      summary: summary.trim(),
      details: details.trim() || summary.trim(),
      location: {
        label: place.label.trim() || place.locality.trim(), locality: place.locality.trim(), taluk: place.taluk, district: place.district,
        ...(coords ? { latitude: coords.lat, longitude: coords.lng, source: 'device' as const, accuracyM: coords.accuracy } : { source: 'manual' as const }),
      },
      ...(trapped ? { reportedImpacts: { peopleTrapped: Number(trapped) } } : {}),
      reporter: { name: name.trim(), phone: phone.trim(), contactPreference: 'phone' },
    }
    const label = `${urgency === 'critical' ? 'SOS' : 'Report'}: ${draft.summary.slice(0, 80)}`
    // No signal: keep it on the phone with the key it would have been sent with.
    const keep = () => {
      if (!box.available || !companion.prepare) return false
      setQueuedId(box.queue(companion.prepare('report', draft), label).id)
      return true
    }
    if (isOffline() && keep()) return
    setSubmitting(true)
    try {
      const result = await companion.submitReport(draft)
      setSubmitted({ reportId: result.reportId, replayed: result.replayed, unverified: result.identity === 'unverified' })
      setContext(await companion.context({ lat: coords?.lat, lng: coords?.lng, locality: draft.location.locality, district: draft.location.district }).catch(() => null))
    } catch (err) {
      // The request may or may not have arrived: the outbox resends it with the same key, so it is never duplicated.
      if (err instanceof CompanionError && err.code === 'network_error' && keep()) return
      setError(err instanceof CompanionError && err.code === 'idempotency_key_reused'
        ? 'This report changed while it was being sent. Check the details and send it again.'
        : err instanceof Error ? err.message : 'The report could not be sent. Try again; it will not be duplicated.')
    } finally {
      setSubmitting(false)
    }
  }

  const received = submitted ?? (queuedSent
    ? { reportId: String(queuedSent.result.reportId ?? ''), replayed: queuedSent.result.replayed === true, unverified: queuedSent.result.identity === 'unverified' }
    : null)

  const reset = () => { setQueuedId(null); setSubmitted(null); setSummary(''); setDetails(''); setTrapped(''); setContext(null) }

  return (
    <div className="cmp-stack">
      <OutboxPanel box={box} kind="report" />
      {queued ? (
        <section className="cmp-card cmp-queued" aria-live="assertive">
          {queuedItem?.state === 'refused' ? (
            <>
              <h2><Siren size={18} aria-hidden="true" /> Your saved report was not accepted</h2>
              <p className="cmp-error" role="alert">{queuedItem.lastError}</p>
              <p className="cmp-note">Nothing reached responders. Check the details and send it again. If anyone is in danger, call 112 now.</p>
            </>
          ) : (
            <>
              <h2><Siren size={18} aria-hidden="true" /> Saved on this phone: NOT SENT YET</h2>
              <p className="cmp-note"><strong>Responders cannot see this report until it is sent.</strong> It goes automatically as soon as there is signal, and this screen changes to show it was received. Do not send it again: it will not be lost. If anyone is in danger, call 112 now.</p>
            </>
          )}
          <button type="button" className="cmp-btn cmp-btn-quiet" onClick={reset}>Report a different emergency</button>
        </section>
      ) : !received ? (
        <form className="cmp-card cmp-form" onSubmit={(e) => void submit(e)}>
          <h2><Siren size={18} aria-hidden="true" /> Report an emergency</h2>
          <p className="cmp-note"><strong>In immediate danger?</strong> Call 112 as well. This report reaches district responders; it is not a phone call.</p>

          <fieldset>
            <legend>How serious is it?</legend>
            <div className="cmp-severity">
              {SEVERITY.map((s) => (
                <label key={s.value} className={`cmp-choice is-${s.value} ${urgency === s.value ? 'is-on' : ''}`}>
                  <input type="radio" name="urgency" value={s.value} checked={urgency === s.value} onChange={() => setUrgency(s.value)} />
                  <strong>{s.label}</strong><span>{s.hint}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <label className="cmp-field"><span>What is happening?</span>
            <input value={summary} onChange={(e) => setSummary(e.target.value)} required maxLength={160} placeholder="e.g. Water entering our house, two elderly people inside" />
          </label>
          <label className="cmp-field"><span>Anything responders should know <small>(optional)</small></span>
            <textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={3} maxLength={2000} placeholder="Landmarks, how deep the water is, who needs help" />
          </label>

          <fieldset>
            <legend>Tags</legend>
            <p className="cmp-sublabel" id="cmp-tag-kind">What kind of problem (pick one)</p>
            <div className="cmp-chips" role="group" aria-labelledby="cmp-tag-kind">
              {CATEGORY.map(({ value, label, icon: Icon }) => (
                <button type="button" key={value} className={`cmp-chip ${category === value ? 'is-on' : ''}`} aria-pressed={category === value} onClick={() => setCategory(value)}>
                  <Icon size={16} aria-hidden="true" />{label}
                </button>
              ))}
            </div>
            <p className="cmp-sublabel" id="cmp-tag-need">Help needed (pick any)</p>
            <div className="cmp-chips" role="group" aria-labelledby="cmp-tag-need">
              {NEEDS.map(({ value, label, icon: Icon }) => {
                const on = needs.includes(value)
                return (
                  <button type="button" key={value} className={`cmp-chip is-need ${on ? 'is-on' : ''}`} aria-pressed={on}
                    onClick={() => setNeeds(on ? needs.filter((n) => n !== value) : [...needs, value])}>
                    <Icon size={16} aria-hidden="true" />{label}
                  </button>
                )
              })}
            </div>
          </fieldset>

          <label className="cmp-field cmp-field-short"><span>People trapped <small>(if known)</small></span>
            <input type="number" min={0} max={500} inputMode="numeric" value={trapped} onChange={(e) => setTrapped(e.target.value)} />
          </label>

          <fieldset>
            <legend>Where?</legend>
            <button type="button" className="cmp-btn cmp-btn-quiet" onClick={locate}><LocateFixed size={16} aria-hidden="true" /> Use my location</button>
            {coords && <p className="cmp-ok"><MapPin size={14} aria-hidden="true" /> Location attached (accurate to about {coords.accuracy} m)</p>}
            {locating && <p className="cmp-muted" role="status">{locating}</p>}
            <div className="cmp-row">
              <label className="cmp-field"><span>Village / ward</span>
                <input value={place.locality} onChange={(e) => setPlace({ ...place, locality: e.target.value })} required placeholder="e.g. Koteshwara" />
              </label>
              <label className="cmp-field"><span>Taluk</span>
                <select value={place.taluk} onChange={(e) => setPlace({ ...place, taluk: e.target.value })}>{TALUKS.map((t) => <option key={t}>{t}</option>)}</select>
              </label>
            </div>
            <label className="cmp-field"><span>Landmark <small>(optional)</small></span>
              <input value={place.label} onChange={(e) => setPlace({ ...place, label: e.target.value })} placeholder="e.g. behind the temple tank" />
            </label>
          </fieldset>

          <div className="cmp-row">
            <label className="cmp-field"><span>Your name{demo && <small> (optional in the demo)</small>}</span><input value={name} onChange={(e) => setName(e.target.value)} required={!demo} maxLength={120} autoComplete="name" /></label>
            <label className="cmp-field"><span>Phone to reach you{demo && <small> (optional in the demo)</small>}</span><input value={phone} onChange={(e) => setPhone(e.target.value)} required={!demo} maxLength={32} type="tel" autoComplete="tel" /></label>
          </div>

          <div className="cmp-photo" aria-disabled="true">
            <Camera size={18} aria-hidden="true" />
            <div><strong>Photo: not available yet</strong><span>No photo storage is connected, so photos cannot be sent. Describe what you see above instead.</span></div>
          </div>

          {error && <p className="cmp-error" role="alert">{error}</p>}
          <button type="submit" className="cmp-btn cmp-btn-primary" disabled={submitting || !summary.trim() || !place.locality.trim()}>
            <Send size={16} aria-hidden="true" /> {submitting ? 'Sending…' : 'Send report'}
          </button>
          <p className="cmp-muted">No signal? Send anyway: the report is saved on this phone and goes automatically when there is signal, never twice.</p>
        </form>
      ) : (
        <section className="cmp-card cmp-sent" aria-live="polite">
          <h2><CircleCheck size={18} aria-hidden="true" /> Report {received.reportId} received</h2>
          <p>{received.replayed ? 'This report had already reached us; nothing was duplicated.' : 'District responders can see it now. Keep your phone nearby.'}</p>
          {received.unverified && <p className="cmp-muted">You reported without an account, so your identity is marked unverified. Responders will call the number you gave to confirm.</p>}
          {context && <AreaContextCard context={context} />}
          <button type="button" className="cmp-btn cmp-btn-quiet" onClick={reset}>Send another report</button>
        </section>
      )}
      {companion.audience === 'public' && <EmailAccessCard onChanged={() => setAccessVersion((v) => v + 1)} />}
      <QuestionsPanel refreshKey={`${received?.reportId ?? ''}:${accessVersion}`} />
      <NotificationsPanel refreshKey={`${received?.reportId ?? ''}:${accessVersion}`} />
      <MyReports refreshKey={`${received?.reportId ?? ''}:${accessVersion}`} />
    </div>
  )
}

function AreaContextCard({ context }: { context: AreaContext }) {
  const w = context.weather
  const aboveDanger = w && w.riverLevelM !== null && w.riverDangerLevelM !== null && w.riverLevelM >= w.riverDangerLevelM
  return (
    <div className="cmp-context">
      <p className="cmp-context-line"><Users size={16} aria-hidden="true" />
        {context.sameAreaReports === 0 ? 'No other reports' : `${context.sameAreaReports} other report${context.sameAreaReports === 1 ? '' : 's'}`}
        {context.basis === 'distance' ? ` within ${context.radiusKm} km` : ' from your village'} in the last {context.windowHours} hours.
      </p>
      {w ? (
        <ul className="cmp-weather" aria-label={`Latest reading from ${w.source}, ${w.ageMinutes} minutes ago`}>
          {w.riverLevelM !== null && <li className={aboveDanger ? 'is-bad' : ''}><Waves size={16} aria-hidden="true" />River {w.riverLevelM} m{w.riverDangerLevelM !== null ? ` (danger level ${w.riverDangerLevelM} m${aboveDanger ? ': above danger' : ''})` : ''}</li>}
          {w.rainfall24hMm !== null && <li><CloudRain size={16} aria-hidden="true" />{w.rainfall24hMm} mm rain in 24 h</li>}
          {w.windKmh !== null && <li><Wind size={16} aria-hidden="true" />Wind {w.windKmh} km/h</li>}
          <li className="cmp-muted">{w.source}, {w.ageMinutes < 90 ? `${w.ageMinutes} min` : `${Math.round(w.ageMinutes / 60)} h`} ago</li>
        </ul>
      ) : <p className="cmp-muted"><CloudRain size={14} aria-hidden="true" /> No recent weather or river reading for this district.</p>}
      {context.risk && <p className={`cmp-risk is-${context.risk.level}`}><ShieldAlert size={16} aria-hidden="true" />Flood risk: {context.risk.level}</p>}
    </div>
  )
}

const STEPS = ['Received', 'Verified', 'Team assigned', 'On the way', 'On scene', 'Completed'] as const
function progress(r: MyReport): { reached: number; note: string | null } {
  const stage = r.response?.stage
  const field = r.response?.field?.status
  let reached = 0
  if (r.verification === 'verified') reached = 1
  if (stage) reached = 2
  if (stage === 'en_route' || field === 'en_route') reached = 3
  if (stage === 'on_scene' || stage === 'operation_underway' || field === 'on_scene') reached = 4
  if (stage === 'resolved' || r.status === 'resolved' || r.status === 'closed') reached = 5
  const note = field === 'blocked' && reached < 5 ? 'The team is held up on the way and is finding another route.'
    : field === 'rescued' ? `Rescue completed${r.response?.field?.rescuedCount ? `: ${r.response.field.rescuedCount} people` : ''}.`
    : r.reportsInIncident > 1 && reached < 5 ? `${r.reportsInIncident - 1} other report${r.reportsInIncident === 2 ? '' : 's'} about the same place were grouped with yours.` : null
  return { reached, note }
}

function MyReports({ refreshKey }: { refreshKey: string }) {
  const companion = useCompanionSource()
  const [reports, setReports] = useState<MyReport[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try { setReports(await companion.myReports()); setError(null) } catch (e) { setError(e instanceof Error ? e.message : 'Could not load your reports') }
  }, [companion])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const id = window.setInterval(() => void load(), companion.pollMs)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [load, refreshKey, companion.pollMs])

  return (
    <section className="cmp-card" aria-labelledby="cmp-mine">
      <h2 id="cmp-mine"><Navigation size={18} aria-hidden="true" /> Your reports</h2>
      {error && <p className="cmp-error">{error}</p>}
      {reports === null && !error && <p className="cmp-muted" role="status">Loading…</p>}
      {reports?.length === 0 && <p className="cmp-muted">You have not sent a report yet.</p>}
      <ul className="cmp-tracker">
        {reports?.map((r) => {
          if (r.dismissal) {
            return (
              <li key={r.id}>
                <p className="cmp-tracker-head"><strong>{r.summary}</strong><span>{r.id} · {new Date(r.createdAt).toLocaleString()}</span></p>
                <p className="cmp-warn">Closed without sending a team: {r.dismissal.message}.</p>
                <p className="cmp-muted">If you still need help, send a new report or call 112.</p>
              </li>
            )
          }
          const { reached, note } = progress(r)
          return (
            <li key={r.id}>
              <p className="cmp-tracker-head"><strong>{r.summary}</strong><span>{r.id} · {new Date(r.createdAt).toLocaleString()}</span></p>
              <ol className="cmp-steps" aria-label={`Progress: ${STEPS[reached]}`}>
                {STEPS.map((s, i) => (
                  <li key={s} className={i < reached ? 'is-done' : i === reached ? 'is-now' : ''}>
                    {i <= reached ? <BadgeCheck size={14} aria-hidden="true" /> : <span className="cmp-dot" aria-hidden="true" />}{s}
                  </li>
                ))}
              </ol>
              {r.response && reached >= 2 && reached < 5 && <p className="cmp-muted">Team: {r.response.agency}</p>}
              {note && <p className={r.response?.field?.status === 'blocked' ? 'cmp-warn' : 'cmp-muted'}>{note}</p>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

import { useState, useSyncExternalStore, type FormEvent } from 'react'
import { AlertTriangle, Anchor, Baby, Home, MapPin, Monitor, Radio, Ship, Siren, Soup, Stethoscope, Users, WifiOff } from 'lucide-react'
import type { SetuRecord, SetuState, Stock } from '../../packages/setu/index.ts'
import { bridge } from './bridge'
import { phone } from './phone'
import { fixOf, fromHere } from './place'
import { language, sendTo, setLanguage, t } from './words'
import { Board } from './Board'
import { first, ordered, peopleIn, since, stageOf } from './needs'

const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '').trim()
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const nameOf = (state: SetuState, device: string) => state.devices[device]?.name ?? 'another phone'
/** The phones this one is talking to right now. */
const linkedIds = () => new Set([...phone.link!.peers.values()].filter((p) => p.identity).map((p) => p.identity!.id))

export default function App() {
  useSyncExternalStore(phone.subscribe, phone.snapshot)
  const [big, setBig] = useState(false)
  if (big && phone.link?.node.root) return <Board close={() => setBig(false)} />
  if (phone.problem) return <Shell><p className="cmp-error" role="alert">{phone.problem} Ask the control phone to report this phone lost, then reinstall and join again.</p></Shell>
  if (!phone.link) return <Shell><Welcome /></Shell>
  if (!phone.link.node.root) return <Shell><Status /><Join /></Shell>
  return <Shell><Status /><Requests /><Jump big={() => setBig(true)} /><Needs /><People /><Supplies /><Team /><Field /></Shell>
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="cmp-app">
      <header className="cmp-header"><p className="cmp-brand"><Siren size={20} aria-hidden="true" /><strong>SETU</strong> <span>{phone.link?.node.me.name ?? 'by ABHEDYA'}</span></p>
        <span className="setu-head-tools">
          {!bridge.real && <span className="cmp-tag is-sim">Test in browser</span>}
          <button className="setu-lang" onClick={() => { setLanguage(language() === 'ml' ? 'en' : 'ml'); phone.refresh() }} aria-label="Language">{language() === 'ml' ? 'English' : 'മലയാളം'}</button>
        </span></header>
      <main className="cmp-main">{children}</main>
    </div>
  )
}

function Welcome() {
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const go = async (found: boolean) => {
    setBusy(true)
    try { await phone.create(name.trim(), found) } catch (e) { phone.refresh((e as Error).message); setBusy(false) }
  }
  return (
    <section className="cmp-card">
      <h1 className="setu-title">Work together without a network</h1>
      <p className="cmp-muted">Phones share needs, missing people and boats over Bluetooth and Wi-Fi. No internet or mobile signal is needed.</p>
      <label className="cmp-field"><span>Your name</span><input value={name} maxLength={30} onChange={(e) => setName(e.target.value)} autoComplete="off" /></label>
      <button className="cmp-btn cmp-btn-primary" disabled={busy || !name.trim()} onClick={() => void go(false)}>Join a team</button>
      <p className="cmp-muted setu-hint">For volunteers. Stand next to the control phone.</p>
      <button className="cmp-btn" disabled={busy || !name.trim()} onClick={() => void go(true)}>Start a new team (control phone)</button>
      <p className="cmp-muted setu-hint">For the coordinator. Only one phone starts the team; it adds the others and registers boats.</p>
      {phone.message && <p className="cmp-error" role="alert">{phone.message}</p>}
    </section>
  )
}

function Status() {
  const peers = [...phone.link!.peers.values()]
  const linked = peers.filter((p) => p.identity)
  const refused = peers.filter((p) => p.refused)
  const [tone, text] = linked.length
    ? ['is-on', `Connected to ${linked.map((p) => p.identity!.name).join(', ')}`]
    : phone.radioOn
      ? ['is-looking', phone.radioDetail || 'Looking for phones nearby…']
      : phone.radioWanted
        ? ['is-problem', phone.radioDetail || 'Starting the radio… If this stays, check Bluetooth, Location and the app’s permissions.']
        : ['is-off', 'Radio off. Keep working: changes go out when you turn it back on.']
  return (
    <section className={`cmp-card setu-status ${tone}`} aria-live="polite">
      <p className="setu-status-line">
        {phone.radioOn ? <Radio size={20} aria-hidden="true" /> : <WifiOff size={20} aria-hidden="true" />}
        <span>{text}</span>
      </p>
      {refused.map((p) => <p key={p.id} className="cmp-warn">{p.name}: {p.refused}</p>)}
      {phone.message && <p className="setu-message" role="status">{phone.message}</p>}
      {bridge.real && phone.radioWanted && (
        <button className={`cmp-btn${phone.carrying ? ' cmp-btn-primary' : ''}`} onClick={() => phone.setCarrying(!phone.carrying)}>
          {phone.carrying ? 'Carrying news: screen can turn off. Tap to stop' : 'Carry news in my pocket'}
        </button>
      )}
      {phone.carrying && <p className="cmp-muted setu-hint">Walk to the other camp. Phones you pass get everything this phone knows, and you bring back theirs.</p>}
      <button className="cmp-btn cmp-btn-quiet" onClick={() => phone.setRadio(!phone.radioWanted)}>{phone.radioWanted ? 'Turn radio off (test)' : 'Turn radio on'}</button>
      {phone.diagnosis && <details><summary className="cmp-muted">Not connecting? Screenshot this</summary><pre className="setu-diagnosis">{phone.diagnosis}</pre></details>}
    </section>
  )
}

function Join() {
  const near = [...phone.link!.peers.values()]
  const [asked, setAsked] = useState('')
  return (
    <section className="cmp-card">
      <h2>Join a team</h2>
      {near.length === 0 && <p className="cmp-muted">Keep this phone next to the control phone, with SETU open on both. It can take up to a minute.</p>}
      {near.map((p) => (
        <div key={p.id} className="setu-row">
          <strong>{p.name}</strong><span>Code <b className="setu-code-big">{p.digits}</b></span>
          <span className="cmp-muted">Join only if both phones show this code.</span>
          <button className="cmp-btn cmp-btn-primary" onClick={() => { setAsked(p.id); phone.link!.askToJoin(p.id) }}>{asked === p.id && !p.refused ? 'Waiting for the control phone…' : 'Codes match, join'}</button>
        </div>
      ))}
    </section>
  )
}

function Requests() {
  return [...phone.link!.peers.values()].filter((p) => p.wantsToJoin).map((p) => (
    <section key={p.id} className="cmp-card setu-row is-clash">
      <strong>{p.wantsToJoin!.name} wants to join</strong><span>Code <b className="setu-code-big">{p.digits}</b></span>
      <span className="cmp-muted">Add it only if the other phone shows the same code.</span>
      <button className="cmp-btn cmp-btn-primary" onClick={() => void phone.link!.approve(p.id).then(() => phone.refresh('Phone added'), (e: Error) => phone.refresh(e.message))}>Codes match, add this phone</button>
    </section>
  ))
}

/** Shortcuts to each section, with counts, so a long list does not hide the rest. */
function Jump({ big }: { big: () => void }) {
  const { records, stock, devices } = phone.link!.node.state
  const count = (t: string) => Object.values(records).filter((r) => r.type === t).length
  const links: Array<[string, string, number]> = [
    ['needs', t('Needs'), count('need')], ['people', t('People'), count('person')],
    ['boats', t('Boats'), Object.keys(stock).length], ['team', t('Team'), Object.keys(devices).length],
  ]
  return (
    <nav className="setu-jump" aria-label="Sections">
      {links.map(([id, label, n]) => <a key={id} href={`#${id}`}>{label} <b>{n}</b></a>)}
      <button className="setu-big" onClick={big}><Monitor size={18} aria-hidden="true" /> {t('Big screen')}</button>
    </nav>
  )
}

const QUICK: Array<[string, typeof Home]> = [['People on a roof', Home], ['Needs a doctor', Stethoscope], ['Food and water', Soup], ['Elderly or children', Baby]]

function Needs() {
  const node = phone.link!.node
  const state = node.state
  const { records, stock, uses } = state
  const [numbers, setNumbers] = useState<Record<string, string>>({})
  const [what, setWhat] = useState('')
  const [withFix, setWithFix] = useState(false)
  const [closing, setClosing] = useState('')
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    const contact = field(form, 'contact')
    const place = field(form, 'place') // read now: the form is cleared before the change runs
    const people = Math.floor(Number(field(form, 'people')))
    const text = what.trim()
    if (!text) return
    const here = withFix ? phone.here : null
    const fields: Record<string, string | number> = { what: text, place }
    if (people > 0) fields.people = people
    if (here) Object.assign(fields, { lat: here.lat, lng: here.lng, acc: Math.round(here.acc * 10) / 10 })
    void phone.act(() => node.record('need', fields, contact ? { phone: contact } : undefined), 'Saved on this phone')
    form.reset(); setWhat(''); setWithFix(false)
  }
  const reveal = async (id: string) => {
    const c = await node.openSealed(id)
    setNumbers({ ...numbers, [id]: c ? String(c.phone) : 'Only the control phone can read this number.' })
  }
  const rescued = (e: FormEvent<HTMLFormElement>, r: SetuRecord, use: string | null) => {
    e.preventDefault()
    const n = Math.floor(Number(field(e.currentTarget, 'rescued')))
    const camp = field(e.currentTarget, 'camp')
    setClosing('')
    void phone.act(async () => {
      await node.edit(r.id, 'status', 'Rescued')
      if (n > 0) await node.edit(r.id, 'rescued', n)
      if (camp) await node.edit(r.id, 'camp', camp)
      if (use) await node.returned(use)
    }, `${n > 0 ? `${n} rescued` : 'Rescued'}${use ? `. ${stock[uses[use].stock].tag} is back with you and can be sent again` : ''}`)
  }
  const heldHere = Object.values(stock).filter((s) => node.held(s.id) > 0)
  const needs = ordered(Object.values(records).filter((r) => r.type === 'need'), uses)
  const waiting = needs.filter((r) => stageOf(r, uses) === 'waiting').length
  return (
    <section className="cmp-card" id="needs">
      <h2>{t('Needs')} {waiting > 0 && <span className="setu-pill is-urgent">{waiting} {t('Waiting').toLowerCase()}</span>}</h2>
      {needs.length === 0 && <p className="cmp-muted">No needs yet. Add one below; every phone in the team will get it.</p>}
      {needs.map((r) => {
        const out = r.uses.map((u) => uses[u]).filter((u) => !u.returned)
        const stage = stageOf(r, uses)
        const status = r.fields.status ?? []
        const where = fromHere(phone.here, fixOf(r))
        const mineOut = out.find((u) => u.by === node.me.id)
        return (
          <article key={r.id} className={`setu-row setu-need is-${stage}${status.length > 1 ? ' is-clash' : ''}`}>
            <strong className="setu-item-title">{first(r, 'what')}{peopleIn(r) > 0 && <span className="setu-count"> · {peopleIn(r)} {peopleIn(r) === 1 ? 'person' : 'people'}</span>}</strong>
            <span className="setu-stage">
              {stage === 'waiting' && <span className="setu-pill is-urgent">{t('Waiting')} {since(r.at)}</span>}
              {stage === 'coming' && <span className="setu-pill is-coming">{t('Boat on the way')}</span>}
              {stage === 'done' && <span className="setu-pill is-good">{t(String(status[0].value))}{first(r, 'rescued') ? `: ${first(r, 'rescued')} safe` : ''}{first(r, 'camp') ? `, at ${first(r, 'camp')}` : ''}</span>}
              {where && <span className="setu-where"><MapPin size={15} aria-hidden="true" /> {where}</span>}
            </span>
            <span className="cmp-muted">{[first(r, 'place'), fixOf(r) && !where ? 'GPS position saved' : '', `added by ${nameOf(state, r.by)} at ${clock(r.at)}`].filter(Boolean).join(' · ')}</span>
            {status.length > 1 && (
              <>
                <span className="cmp-warn"><AlertTriangle size={16} aria-hidden="true" /> Two phones said different things while apart. Tap the right one.</span>
                {status.map((a) => <button key={a.op} className="cmp-btn setu-answer" onClick={() => void phone.act(() => node.edit(r.id, 'status', a.value), `Need: ${String(a.value)}`)}>{String(a.value)} <span className="cmp-muted">said {nameOf(state, a.by)} at {clock(a.at)}</span></button>)}
              </>
            )}
            {out.map((u) => (
              <div key={u.id} className="setu-sent">
                <Ship size={18} aria-hidden="true" />
                <span><b>{stock[u.stock].tag}{stock[u.stock].total > 1 ? ` × ${u.q}` : ''}</b> sent here by {nameOf(state, u.by)} at {clock(u.at)}</span>
                {u.by === node.me.id && <button className="setu-link" onClick={() => void phone.act(() => node.returned(u.id), `${stock[u.stock].tag} is back with you and can be sent again`)}>{stock[u.stock].tag} came back, no rescue</button>}
              </div>
            ))}
            {stage !== 'done' && closing !== r.id && (mineOut || stage === 'waiting') && (
              <button className="cmp-btn" onClick={() => setClosing(r.id)}>{mineOut ? `${t('Rescued')}: ${stock[mineOut.stock].tag} came back` : t('Already safe: close this need')}</button>
            )}
            {closing === r.id && (
              <form className="setu-close" onSubmit={(e) => rescued(e, r, mineOut?.id ?? null)}>
                <label className="cmp-field"><span>{t('People brought to safety')}</span><input name="rescued" type="number" min={0} max={10000} defaultValue={peopleIn(r) || ''} /></label>
                <label className="cmp-field"><span>Taken to (camp or hospital)</span><input name="camp" maxLength={60} /></label>
                <div className="setu-actions"><button className="cmp-btn cmp-btn-primary">{t('Save')}</button><button type="button" className="cmp-btn cmp-btn-quiet" onClick={() => setClosing('')}>{t('Cancel')}</button></div>
              </form>
            )}
            {stage === 'waiting' && heldHere.length > 0 && (
              <div className="setu-actions">
                {heldHere.map((s) => <button key={s.id} className="cmp-btn cmp-btn-primary" onClick={() => void phone.act(() => node.use(s.id, r.id), `${s.tag} sent to “${first(r, 'what')}”`)}>{sendTo(s.total > 1 ? `1 ${s.tag}` : s.tag)}</button>)}
              </div>
            )}
            {r.hasSealed && !numbers[r.id] && <button className="cmp-btn cmp-btn-quiet" onClick={() => void reveal(r.id)}>Show contact number</button>}
            {numbers[r.id] && <span className="cmp-muted">{numbers[r.id]}</span>}
          </article>
        )
      })}
      {Object.keys(stock).length > 0 && heldHere.length === 0 && waiting > 0 && (
        <p className="cmp-muted setu-hint">No boats on this phone, so you cannot send one. See Boats for who has them.</p>
      )}
      <form className="cmp-form setu-form" onSubmit={add}>
        <div className="setu-quick" role="group" aria-label="Quick needs">
          {QUICK.map(([label, Icon]) => (
            <button key={label} type="button" className={`setu-quick-btn${what === t(label) ? ' is-picked' : ''}`} onClick={() => setWhat(t(label))}>
              <Icon size={26} aria-hidden="true" /><span>{t(label)}</span>
            </button>
          ))}
        </div>
        <label className="cmp-field"><span>{t('What is needed')}</span><input name="what" value={what} onChange={(e) => setWhat(e.target.value)} maxLength={120} required placeholder="3 people on a roof" /></label>
        <label className="cmp-field"><span>{t('How many people')}</span><input name="people" type="number" inputMode="numeric" min={0} max={10000} /></label>
        <label className="cmp-field"><span>{t('Where')}</span><input name="place" maxLength={80} placeholder="Behind the temple" /></label>
        <div className="setu-gps">
          {withFix && phone.here
            ? <span className="setu-pill is-good"><MapPin size={14} aria-hidden="true" /> GPS saved, within {Math.round(phone.here.acc)} m</span>
            : <button type="button" className="cmp-btn" disabled={phone.locating} onClick={() => { setWithFix(true); phone.locate() }}><MapPin size={18} aria-hidden="true" /> {phone.locating ? 'Finding GPS… (up to a minute outdoors)' : t('Add my GPS position')}</button>}
          {withFix && phone.placeProblem && <span className="cmp-warn">{phone.placeProblem}</span>}
          <span className="cmp-muted setu-hint">GPS needs no internet. Add it only when standing at the need.</span>
        </div>
        <label className="cmp-field"><span>Phone number <small>(only the control phone can read it)</small></span><input name="contact" type="tel" maxLength={20} /></label>
        <button className="cmp-btn cmp-btn-primary">{t('Add need')}</button>
      </form>
    </section>
  )
}

function People() {
  const node = phone.link!.node
  const state = node.state
  const people = Object.values(state.records).filter((r) => r.type === 'person').reverse()
  return (
    <section className="cmp-card" id="people">
      <h2><Users size={18} aria-hidden="true" /> {t('Missing people')}</h2>
      {people.length === 0 && <p className="cmp-muted">No missing people recorded.</p>}
      {people.map((r) => {
        const answers = r.fields.status ?? []
        const clash = answers.length > 1
        const now = String(answers[0]?.value ?? '')
        const set = (v: string) => void phone.act(() => node.edit(r.id, 'status', v), `${first(r, 'name')}: ${v}`)
        return (
          <article key={r.id} className={`setu-row${clash ? ' is-clash' : ''}`}>
            <strong className="setu-item-title">{first(r, 'name')}</strong>
            {clash ? (
              <>
                <span className="cmp-warn"><AlertTriangle size={16} aria-hidden="true" /> Two phones said different things while apart. Tap the right one.</span>
                {answers.map((a) => <button key={a.op} className="cmp-btn setu-answer" onClick={() => set(String(a.value))}>{String(a.value)} <span className="cmp-muted">said {nameOf(state, a.by)} at {clock(a.at)}</span></button>)}
              </>
            ) : (
              <>
                <span><span className={`setu-pill ${now === 'Found' ? 'is-good' : 'is-bad'}`}>{now ? t(now) : 'Unknown'}</span> <span className="cmp-muted">said {nameOf(state, answers[0]?.by ?? '')}{answers[0] ? ` at ${clock(answers[0].at)}` : ''}</span></span>
                <div className="setu-actions">{['Found', 'Missing'].filter((v) => v !== now).map((v) => <button key={v} className="cmp-btn" onClick={() => set(v)}>{t(`Mark ${v.toLowerCase()}`)}</button>)}</div>
              </>
            )}
          </article>
        )
      })}
      <form className="cmp-form setu-form" onSubmit={(e) => {
        e.preventDefault()
        const name = field(e.currentTarget, 'name')
        if (name) void phone.act(() => node.record('person', { name, status: 'Missing' }), `${name} added as missing`)
        e.currentTarget.reset()
      }}>
        <label className="cmp-field"><span>{t('Missing person’s name')}</span><input name="name" maxLength={60} required /></label>
        <button className="cmp-btn">{t('Add missing person')}</button>
      </form>
    </section>
  )
}

/** Where each unit of a boat or supply is right now, as far as this phone knows. */
function whereabouts(state: SetuState, s: Stock, me: string) {
  const out = Object.values(state.uses).filter((u) => u.stock === s.id && !u.returned)
  const others = Object.entries(s.held).filter(([d, q]) => q > 0 && d !== me)
  return { mine: s.held[me] ?? 0, out, others }
}

function Supplies() {
  const node = phone.link!.node
  const state = node.state
  const { stock, devices, records } = state
  const isControl = devices[node.me.id]?.role === 'coordinator'
  const others = Object.values(devices).filter((d) => d.id !== node.me.id && !d.lost)
  const give = (s: Stock, to: string) => void phone.act(() => node.handOver(s.id, to), `${s.tag} handed to ${devices[to].name}. It is theirs as soon as your phones meet.`)
  return (
    <section className="cmp-card" id="boats">
      <h2><Anchor size={18} aria-hidden="true" /> {t('Boats and supplies')}</h2>
      <Idle give={give} />
      <p className="cmp-muted setu-hint">Each boat is held by one phone at a time, so two teams can never be promised the same one. Hand it over here; send it to a need from the need’s card.</p>
      {Object.values(stock).length === 0 && <p className="cmp-muted">{isControl ? 'No boats yet. Register one below.' : 'No boats yet. The control phone registers them.'}</p>}
      {Object.values(stock).map((s) => {
        const { mine, out, others: elsewhere } = whereabouts(state, s, node.me.id)
        const single = s.total === 1
        return (
          <article key={s.id} className="setu-row">
            <strong className="setu-item-title">{s.tag}{single ? '' : ` (${s.total})`}</strong>
            {mine > 0 && <span className="setu-pill is-good">{single ? 'With you: you can send it' : `${mine} with you`}</span>}
            {elsewhere.map(([d, q]) => <span key={d}>{single ? 'With' : `${q} with`} <b>{nameOf(state, d)}</b> <span className="cmp-muted">(last this phone heard)</span></span>)}
            {out.map((u) => <span key={u.id}><span className="setu-pill is-out">Out on a job</span> {single ? '' : `${u.q} `}sent to “{first(records[u.record], 'what')}” by {nameOf(state, u.by)}</span>)}
            {mine === 0 && elsewhere.length === 0 && out.length === 0 && <span className="cmp-muted">None left.</span>}
            {s.duplicateTag && <span className="cmp-warn">Another boat has this name. Check in person that they are different boats.</span>}
            {mine > 0 && others.length > 0 && <div className="setu-actions">{others.map((o) => <button key={o.id} className="cmp-btn" onClick={() => give(s, o.id)}>Hand {single ? '' : '1 '}to {o.name}</button>)}</div>}
          </article>
        )
      })}
      {isControl && (
        <form className="cmp-form setu-form" onSubmit={(e) => {
          e.preventDefault()
          const tag = field(e.currentTarget, 'tag')
          const q = Number(field(e.currentTarget, 'q'))
          void phone.act(() => node.addStock(tag, q === 1 ? 'boat' : 'supply', q), `${tag} registered and held by you`)
          e.currentTarget.reset()
        }}>
          <label className="cmp-field"><span>Boat or supply name</span><input name="tag" maxLength={30} required placeholder="Boat 1" /></label>
          <label className="cmp-field"><span>How many</span><input name="q" type="number" min={1} max={100000} defaultValue={1} required /></label>
          <button className="cmp-btn">Register</button>
        </form>
      )}
    </section>
  )
}

function Team() {
  const node = phone.link!.node
  const devices = Object.values(node.state.devices)
  const isControl = node.state.devices[node.me.id]?.role === 'coordinator'
  const linked = linkedIds()
  const [sure, setSure] = useState('')
  return (
    <section className="cmp-card" id="team">
      <h2>{t('Team phones')}</h2>
      {devices.map((d) => (
        <div key={d.id} className="setu-row">
          <strong>{d.name}{d.id === node.me.id ? ' (you)' : ''}</strong>
          <span className={d.lost ? 'cmp-warn' : 'cmp-muted'}>
            {d.revoked ? 'Added by a lost phone. Phones will not share with it.' : d.lost ? 'Reported lost. Phones will not share with it.' : d.role === 'coordinator' ? 'Control phone' : 'Volunteer'}
            {!d.lost && d.id !== node.me.id && (linked.has(d.id) ? <b className="setu-near"> · connected now</b> : ' · not nearby')}
          </span>
          {node.forked.has(d.id) && <span className="cmp-warn">This phone may have been copied. Check it in person.</span>}
          {isControl && !d.lost && d.id !== node.me.id && <button className="cmp-btn cmp-btn-quiet" onClick={() => { if (sure === d.id) { setSure(''); void phone.act(() => node.reportLost(d.id), `${d.name}’s phone reported lost`) } else setSure(d.id) }}>{sure === d.id ? 'Tap again to confirm' : 'Report lost'}</button>}
        </div>
      ))}
      <p className="cmp-sublabel">{node.ops.length} signed entries on this phone</p>
    </section>
  )
}

/** Times and counts for the deck: how long phones took to connect and to share, and battery use. */
function Field() {
  const node = phone.link!.node
  const [copied, setCopied] = useState('')
  phone.field.sample()
  const device = phone.diagnosis.split('\n')[0] || 'browser test'
  const report = phone.field.report(device)
  const copy = () => navigator.clipboard.writeText(report).then(() => setCopied('Copied'), () => setCopied('Could not copy. Take a screenshot instead.'))
  const fifty = () => void phone.act(async () => {
    for (let i = 1; i <= 50; i++) await node.record('need', { what: `Test need ${i} of 50`, place: 'Field test' })
  }, '50 test needs added. Now connect the other phone and read its field test.')
  return (
    <section className="cmp-card" id="field">
      <details>
        <summary><h2 className="setu-inline">Field test</h2></summary>
        <p className="cmp-muted setu-hint">Real numbers for range, connection time, sharing time and battery. Note the distance between the phones each time they connect. Holds no names or needs.</p>
        <pre className="setu-diagnosis">{report}</pre>
        <button className="cmp-btn" onClick={() => void copy()}>Copy results</button>
        {copied && <p className="cmp-muted">{copied}</p>}
        <button className="cmp-btn cmp-btn-quiet" onClick={fifty}>Add 50 test needs (to time sharing)</button>
        <p className="cmp-muted setu-hint">Only in a test team: entries are signed and can never be deleted.</p>
      </details>
    </section>
  )
}

/**
 * The cost of one holder per boat is that a boat can sit idle on one phone while another team has
 * none. When such a phone is connected right now, the holder is offered a one-tap hand-over, which
 * reaches the other phone at once.
 */
function Idle({ give }: { give: (s: Stock, to: string) => void }) {
  const node = phone.link!.node
  const state = node.state
  const mine = Object.values(state.stock).filter((s) => node.held(s.id) > 0 && s.total === 1)
  if (mine.length < 2) return null // keep at least one boat for this team
  const waiting = Object.values(state.records).filter((r) => r.type === 'need' && stageOf(r, state.uses) === 'waiting').length
  const without = [...linkedIds()].filter((d) => state.devices[d] && !state.devices[d].lost && Object.values(state.stock).every((s) => (s.held[d] ?? 0) === 0))
  if (without.length === 0) return null
  const boat = mine[mine.length - 1]
  return (
    <div className="setu-idle" role="status">
      <strong>You have {mine.length} boats ready. {without.map((d) => state.devices[d].name).join(', ')} {without.length === 1 ? 'has' : 'have'} none.</strong>
      {waiting > 0 && <span className="cmp-muted">{waiting} {waiting === 1 ? 'need is' : 'needs are'} waiting.</span>}
      <div className="setu-actions">{without.map((d) => <button key={d} className="cmp-btn cmp-btn-primary" onClick={() => give(boat, d)}>Hand {boat.tag} to {state.devices[d].name}</button>)}</div>
    </div>
  )
}

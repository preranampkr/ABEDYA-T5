import { useState, useSyncExternalStore, type FormEvent } from 'react'
import { AlertTriangle, Anchor, Radio, Ship, Siren, Users, WifiOff } from 'lucide-react'
import type { SetuRecord, SetuState, Stock } from '../../packages/setu/index.ts'
import { bridge } from './bridge'
import { phone } from './phone'

const first = (r: SetuRecord, f: string) => String(r.fields[f]?.[0]?.value ?? '')
const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '').trim()
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const nameOf = (state: SetuState, device: string) => state.devices[device]?.name ?? 'another phone'
/** The phones this one is talking to right now. */
const linkedIds = () => new Set([...phone.link!.peers.values()].filter((p) => p.identity).map((p) => p.identity!.id))

export default function App() {
  useSyncExternalStore(phone.subscribe, phone.snapshot)
  if (phone.problem) return <Shell><p className="cmp-error" role="alert">{phone.problem} Ask the control phone to report this phone lost, then reinstall and join again.</p></Shell>
  if (!phone.link) return <Shell><Welcome /></Shell>
  if (!phone.link.node.root) return <Shell><Status /><Join /></Shell>
  return <Shell><Status /><Requests /><Jump /><Needs /><People /><Supplies /><Team /></Shell>
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="cmp-app">
      <header className="cmp-header"><p className="cmp-brand"><Siren size={20} aria-hidden="true" /><strong>SETU</strong> <span>{phone.link?.node.me.name ?? 'by ABHEDYA'}</span></p>
        {!bridge.real && <span className="cmp-tag is-sim">Test in browser</span>}</header>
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
function Jump() {
  const { records, stock, devices } = phone.link!.node.state
  const count = (t: string) => Object.values(records).filter((r) => r.type === t).length
  const links: Array<[string, string, number]> = [
    ['needs', 'Needs', count('need')], ['people', 'People', count('person')],
    ['boats', 'Boats', Object.keys(stock).length], ['team', 'Team', Object.keys(devices).length],
  ]
  return (
    <nav className="setu-jump" aria-label="Sections">
      {links.map(([id, label, n]) => <a key={id} href={`#${id}`}>{label} <b>{n}</b></a>)}
    </nav>
  )
}

function Needs() {
  const node = phone.link!.node
  const state = node.state
  const { records, stock, uses } = state
  const [numbers, setNumbers] = useState<Record<string, string>>({})
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    const what = field(form, 'what')
    const contact = field(form, 'contact')
    const place = field(form, 'place') // read now: the form is cleared before the change runs
    if (!what) return
    void phone.act(() => node.record('need', { what, place }, contact ? { phone: contact } : undefined), 'Saved on this phone')
    form.reset()
  }
  const reveal = async (id: string) => {
    const c = await node.openSealed(id)
    setNumbers({ ...numbers, [id]: c ? String(c.phone) : 'Only the control phone can read this number.' })
  }
  const heldHere = Object.values(stock).filter((s) => node.held(s.id) > 0)
  const needs = Object.values(records).filter((r) => r.type === 'need').reverse()
  return (
    <section className="cmp-card" id="needs">
      <h2>Needs</h2>
      {needs.length === 0 && <p className="cmp-muted">No needs yet. Add one below; every phone in the team will get it.</p>}
      {needs.map((r) => {
        const out = r.uses.map((u) => uses[u]).filter((u) => !u.returned)
        return (
          <article key={r.id} className="setu-row">
            <strong className="setu-item-title">{first(r, 'what')}</strong>
            <span className="cmp-muted">{[first(r, 'place'), `added by ${nameOf(state, r.by)} at ${clock(r.at)}`].filter(Boolean).join(' · ')}</span>
            {out.map((u) => (
              <div key={u.id} className="setu-sent">
                <Ship size={18} aria-hidden="true" />
                <span><b>{stock[u.stock].tag}{stock[u.stock].total > 1 ? ` × ${u.q}` : ''}</b> sent here by {nameOf(state, u.by)} at {clock(u.at)}</span>
                {u.by === node.me.id && <button className="setu-link" onClick={() => void phone.act(() => node.returned(u.id), `${stock[u.stock].tag} is back with you and can be sent again`)}>{stock[u.stock].tag} came back</button>}
              </div>
            ))}
            {heldHere.length > 0 && (
              <div className="setu-actions">
                {heldHere.map((s) => <button key={s.id} className="cmp-btn" onClick={() => void phone.act(() => node.use(s.id, r.id), `${s.tag} sent to “${first(r, 'what')}”`)}>Send {s.total > 1 ? `1 ${s.tag}` : s.tag} to this need</button>)}
              </div>
            )}
            {r.hasSealed && !numbers[r.id] && <button className="cmp-btn cmp-btn-quiet" onClick={() => void reveal(r.id)}>Show contact number</button>}
            {numbers[r.id] && <span className="cmp-muted">{numbers[r.id]}</span>}
          </article>
        )
      })}
      {Object.keys(stock).length > 0 && heldHere.length === 0 && needs.length > 0 && (
        <p className="cmp-muted setu-hint">No boats on this phone, so you cannot send one. See Boats for who has them.</p>
      )}
      <form className="cmp-form setu-form" onSubmit={add}>
        <label className="cmp-field"><span>What is needed</span><input name="what" maxLength={120} required placeholder="3 people on a roof" /></label>
        <label className="cmp-field"><span>Where</span><input name="place" maxLength={80} placeholder="Behind the temple" /></label>
        <label className="cmp-field"><span>Phone number <small>(only the control phone can read it)</small></span><input name="contact" type="tel" maxLength={20} /></label>
        <button className="cmp-btn">Add need</button>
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
      <h2><Users size={18} aria-hidden="true" /> People</h2>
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
                <span><span className={`setu-pill ${now === 'Found' ? 'is-good' : 'is-bad'}`}>{now || 'Unknown'}</span> <span className="cmp-muted">said {nameOf(state, answers[0]?.by ?? '')}{answers[0] ? ` at ${clock(answers[0].at)}` : ''}</span></span>
                <div className="setu-actions">{['Found', 'Missing'].filter((v) => v !== now).map((v) => <button key={v} className="cmp-btn" onClick={() => set(v)}>Mark {v.toLowerCase()}</button>)}</div>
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
        <label className="cmp-field"><span>Missing person’s name</span><input name="name" maxLength={60} required /></label>
        <button className="cmp-btn">Add missing person</button>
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
      <h2><Anchor size={18} aria-hidden="true" /> Boats and supplies</h2>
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
      <h2>Team phones</h2>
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

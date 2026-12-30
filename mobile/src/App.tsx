import { useState, useSyncExternalStore, type FormEvent } from 'react'
import { AlertTriangle, Radio, Siren, WifiOff } from 'lucide-react'
import type { SetuRecord, Stock } from '../../packages/setu/index.ts'
import { bridge } from './bridge'
import { phone } from './phone'

const first = (r: SetuRecord, f: string) => String(r.fields[f]?.[0]?.value ?? '')
const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '').trim()

export default function App() {
  useSyncExternalStore(phone.subscribe, phone.snapshot)
  if (phone.problem) return <Shell><p className="cmp-error" role="alert">{phone.problem} Ask the control phone to report this phone lost, then reinstall and join again.</p></Shell>
  if (!phone.link) return <Shell><Welcome /></Shell>
  if (!phone.link.node.root) return <Shell><Status /><Join /></Shell>
  return <Shell><Status /><Requests /><Needs /><People /><Supplies /><Team /></Shell>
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
      <label className="cmp-field"><span>Your name</span><input value={name} maxLength={30} onChange={(e) => setName(e.target.value)} autoComplete="off" /></label>
      <button className="cmp-btn cmp-btn-primary" disabled={busy || !name.trim()} onClick={() => void go(false)}>Join a team</button>
      <button className="cmp-btn" disabled={busy || !name.trim()} onClick={() => void go(true)}>Start a new team (control phone)</button>
      {phone.message && <p className="cmp-error" role="alert">{phone.message}</p>}
    </section>
  )
}

function Status() {
  const linked = [...phone.link!.peers.values()].filter((p) => p.identity)
  const refused = [...phone.link!.peers.values()].filter((p) => p.refused)
  return (
    <section className="cmp-card setu-status" aria-live="polite">
      <p className={linked.length ? 'cmp-ok' : 'cmp-muted'}>
        {phone.radioOn ? <Radio size={18} aria-hidden="true" /> : <WifiOff size={18} aria-hidden="true" />}{' '}
        {!phone.radioOn ? phone.radioDetail || 'Cut off. You can keep working.' : linked.length ? `Connected to ${linked.map((p) => p.identity!.name).join(', ')}` : phone.radioDetail || 'Looking for phones nearby'}
      </p>
      {refused.map((p) => <p key={p.id} className="cmp-warn">{p.name}: {p.refused}</p>)}
      {phone.message && <p className="setu-message">{phone.message}</p>}
      <button className="cmp-btn cmp-btn-quiet" onClick={() => phone.setRadio(!phone.radioOn)}>{phone.radioOn ? 'Cut this phone off (demo)' : 'Reconnect'}</button>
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
      <button className="cmp-btn cmp-btn-primary" onClick={() => void phone.link!.approve(p.id).then(() => phone.refresh('Phone added'), (e: Error) => phone.refresh(e.message))}>Codes match, add this phone</button>
    </section>
  ))
}

function Needs() {
  const node = phone.link!.node
  const { records, stock, uses, devices } = node.state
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
  return (
    <section className="cmp-card">
      <h2>Needs</h2>
      {Object.values(records).filter((r) => r.type === 'need').reverse().map((r) => (
        <article key={r.id} className="setu-row">
          <strong>{first(r, 'what')}</strong><span className="cmp-muted">{first(r, 'place')}</span>
          {r.uses.map((u) => uses[u]).filter((u) => !u.returned).map((u) => (
            <span key={u.id} className="cmp-ok">{stock[u.stock].tag}{stock[u.stock].total > 1 ? ` × ${u.q}` : ''} sent by {devices[u.by]?.name}
              {u.by === node.me.id && stock[u.stock].total === 1 && <button className="setu-link" onClick={() => void phone.act(() => node.returned(u.id), 'It is back and can be sent again')}>It came back</button>}</span>
          ))}
          <div className="setu-actions">
            {Object.values(stock).map((s) => <button key={s.id} className="cmp-btn" onClick={() => void phone.act(() => node.use(s.id, r.id), `Sent ${s.tag}`)}>Send {s.tag}</button>)}
            {r.hasSealed && !numbers[r.id] && <button className="cmp-btn cmp-btn-quiet" onClick={() => void reveal(r.id)}>Contact</button>}
          </div>
          {numbers[r.id] && <span className="cmp-muted">{numbers[r.id]}</span>}
        </article>
      ))}
      <form className="cmp-form setu-form" onSubmit={add}>
        <label className="cmp-field"><span>What is needed</span><input name="what" maxLength={120} required /></label>
        <label className="cmp-field"><span>Where</span><input name="place" maxLength={80} /></label>
        <label className="cmp-field"><span>Phone number <small>(only the control phone can read it)</small></span><input name="contact" type="tel" maxLength={20} /></label>
        <button className="cmp-btn">Add need</button>
      </form>
    </section>
  )
}

function People() {
  const node = phone.link!.node
  const { records, devices } = node.state
  return (
    <section className="cmp-card">
      <h2>People</h2>
      {Object.values(records).filter((r) => r.type === 'person').reverse().map((r) => {
        const answers = r.fields.status ?? []
        const clash = answers.length > 1
        const set = (v: string) => void phone.act(() => node.edit(r.id, 'status', v), `${first(r, 'name')}: ${v}`)
        return (
          <article key={r.id} className={`setu-row${clash ? ' is-clash' : ''}`}>
            <strong>{first(r, 'name')}</strong>
            {clash && <span className="cmp-warn"><AlertTriangle size={16} aria-hidden="true" /> Two answers. Which is right?</span>}
            {answers.map((a) => clash
              ? <button key={a.op} className="cmp-btn setu-answer" onClick={() => set(String(a.value))}>{String(a.value)} <span className="cmp-muted">said {devices[a.by]?.name}</span></button>
              : <span key={a.op} className="cmp-muted">{String(a.value)}, said {devices[a.by]?.name}</span>)}
            {!clash && <div className="setu-actions">{['Found', 'Missing'].map((v) => <button key={v} className="cmp-btn" onClick={() => set(v)}>Mark {v.toLowerCase()}</button>)}</div>}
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
        <button className="cmp-btn">Add person</button>
      </form>
    </section>
  )
}

function Supplies() {
  const node = phone.link!.node
  const { stock, devices } = node.state
  const isControl = devices[node.me.id]?.role === 'coordinator'
  const others = Object.values(devices).filter((d) => d.id !== node.me.id && !d.lost)
  const give = (s: Stock, to: string) => void phone.act(() => node.handOver(s.id, to), `Gave ${s.tag} to ${devices[to].name}. They can use it once your phones have met.`)
  return (
    <section className="cmp-card">
      <h2>Boats and supplies</h2>
      {Object.values(stock).map((s) => {
        const mine = node.held(s.id)
        return (
          <article key={s.id} className="setu-row">
            <strong>{s.tag}</strong>
            <span className={mine ? 'cmp-ok' : 'cmp-muted'}>{mine ? (s.total > 1 ? `${mine} held by you` : 'Held by you') : 'Not held by you'}</span>
            {Object.entries(s.held).filter(([d, q]) => q > 0 && d !== node.me.id).map(([d, q]) => <span key={d} className="cmp-muted">{s.total > 1 ? `${q} with ` : 'With '}{devices[d]?.name}, last this phone heard</span>)}
            {mine > 0 && others.length > 0 && <div className="setu-actions">{others.map((o) => <button key={o.id} className="cmp-btn" onClick={() => give(s, o.id)}>Give {s.total > 1 ? '1 ' : ''}to {o.name}</button>)}</div>}
          </article>
        )
      })}
      {isControl && (
        <form className="cmp-form setu-form" onSubmit={(e) => {
          e.preventDefault()
          const tag = field(e.currentTarget, 'tag')
          const q = Number(field(e.currentTarget, 'q'))
          void phone.act(() => node.addStock(tag, q === 1 ? 'boat' : 'supply', q), `${tag} added`)
          e.currentTarget.reset()
        }}>
          <label className="cmp-field"><span>Boat or supply name</span><input name="tag" maxLength={30} required /></label>
          <label className="cmp-field"><span>How many</span><input name="q" type="number" min={1} max={100000} defaultValue={1} required /></label>
          <button className="cmp-btn">Add</button>
        </form>
      )}
    </section>
  )
}

function Team() {
  const node = phone.link!.node
  const devices = Object.values(node.state.devices)
  const isControl = node.state.devices[node.me.id]?.role === 'coordinator'
  const [sure, setSure] = useState('')
  return (
    <section className="cmp-card">
      <h2>Team phones</h2>
      {devices.map((d) => (
        <div key={d.id} className="setu-row">
          <strong>{d.name}{d.id === node.me.id ? ' (you)' : ''}</strong>
          <span className={d.lost ? 'cmp-warn' : 'cmp-muted'}>{d.lost ? 'Reported lost. Phones will not share with it.' : d.role === 'coordinator' ? 'Control phone' : 'Volunteer'}</span>
          {node.forked.has(d.id) && <span className="cmp-warn">This phone may have been copied. Check it in person.</span>}
          {isControl && !d.lost && d.id !== node.me.id && <button className="cmp-btn cmp-btn-quiet" onClick={() => { if (sure === d.id) { setSure(''); void phone.act(() => node.reportLost(d.id), `${d.name}’s phone reported lost`) } else setSure(d.id) }}>{sure === d.id ? 'Tap again to confirm' : 'Report lost'}</button>}
        </div>
      ))}
      <p className="cmp-sublabel">{node.ops.length} signed entries on this phone</p>
    </section>
  )
}

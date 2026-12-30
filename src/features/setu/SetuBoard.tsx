import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowRight, Check, Lock, RotateCcw, Smartphone } from 'lucide-react'
import { meet, type SetuNode, type SetuRecord } from '../../../packages/setu/index.ts'
import { runTrial, type TrialResult } from '../../../packages/setu/simulate.ts'
import { STORY, createScenario, type Scenario } from './scenario'
import '../companion/companion.css'
import './setu.css'

const show = (r: SetuRecord, f: string) => String(r.fields[f]?.[0]?.value ?? '')

/** Four phones with no network. Step through the story or press anything on any phone. */
export default function SetuBoard() {
  const [scenario, setScenario] = useState<Scenario | null>(null)
  const [selected, setSelected] = useState(0)
  const [step, setStep] = useState(0)
  const [message, setMessage] = useState('')
  const [groups, setGroups] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refresh = useCallback(async (s: Scenario) => {
    const prints = await Promise.all(s.phones.map((p) => p.fingerprint()))
    const seen = [...new Set(prints)]
    setGroups(prints.map((p) => 'ABCD'[seen.indexOf(p)]))
  }, [])
  const start = useCallback(async () => {
    try {
      const s = await createScenario()
      await refresh(s)
      setScenario(s)
      setSelected(0)
      setStep(0)
      setMessage('')
    } catch { setError('This browser cannot run the demo: it needs Web Crypto, which works on https pages and localhost.') }
  }, [refresh])
  useEffect(() => { void start() }, [start])

  const act = async (fn: () => Promise<string>) => {
    if (!scenario || busy) return
    setBusy(true)
    try { setMessage(await fn()) } catch (e) { setMessage(`Refused. ${(e as Error).message}`) }
    await refresh(scenario)
    setBusy(false)
  }
  if (error) return <p className="cmp-error" role="alert">{error}</p>
  if (!scenario) return <p className="cmp-muted">Setting up four phones…</p>

  const next = STORY[step]
  const agree = new Set(groups).size === 1
  return (
    <div className="cmp-stack">
      <section className="setu-intro">
        <h1>When the network dies</h1>
        <p className="cmp-muted">Four phones, no signal. They only share when they meet. Practice data, made up for this demo.</p>
      </section>

      <section className="setu-phones" aria-label="Phones">
        {scenario.phones.map((p, i) => (
          <button key={p.me.id} type="button" className="setu-phone" aria-pressed={i === selected} onClick={() => setSelected(i)}>
            <Smartphone size={20} aria-hidden="true" />
            <strong>{p.me.name}</strong>
            <span className={`setu-view is-${groups[i]}`}>Version {groups[i]}</span>
          </button>
        ))}
      </section>
      <p className={agree ? 'cmp-ok' : 'cmp-warn'}>{agree ? 'All four phones show the same thing.' : 'Phones with different letters know different things right now.'}</p>

      <section className="cmp-card setu-story" aria-live="polite">
        {message && <p className="setu-message">{message}</p>}
        {next ? (
          <button type="button" className="cmp-btn cmp-btn-primary" disabled={busy}
            onClick={() => { void act(() => next.run(scenario)); setSelected(next.phone); setStep(step + 1) }}>
            {next.title} <ArrowRight size={16} aria-hidden="true" />
          </button>
        ) : <p className="cmp-ok"><Check size={16} aria-hidden="true" /> End of the story. Try your own below.</p>}
        <p className="cmp-sublabel">Step {Math.min(step + 1, STORY.length)} of {STORY.length}
          <button type="button" className="setu-link" onClick={() => void start()}><RotateCcw size={14} aria-hidden="true" /> Start again</button>
        </p>
      </section>

      <Phone key={scenario.phones[selected].me.id} node={scenario.phones[selected]} scenario={scenario} busy={busy} act={act} />
      <StressTest />
    </div>
  )
}

interface PhoneProps { node: SetuNode; scenario: Scenario; busy: boolean; act: (fn: () => Promise<string>) => Promise<void> }

function Phone({ node, scenario, busy, act }: PhoneProps) {
  const { records, stock, uses, devices } = node.state
  const [need, setNeed] = useState('')
  const [locked, setLocked] = useState('')
  const [contact, setContact] = useState('')
  const others = scenario.phones.filter((p) => p !== node)
  const list = Object.values(records)
  const nameOf = (id: string) => devices[id]?.name ?? 'Unknown phone'

  return (
    <section className="cmp-card setu-screen">
      <h2><Smartphone size={18} aria-hidden="true" /> {node.me.name}'s phone</h2>

      <h3>Needs</h3>
      {list.filter((r) => r.type === 'need').map((r) => (
        <article key={r.id} className="setu-row">
          <strong>{show(r, 'what')}</strong>
          <span className="cmp-muted">{show(r, 'place')}</span>
          {r.uses.map((u) => uses[u]).filter((u) => !u.returned).map((u) => (
            <span key={u.id} className="cmp-ok">{u.q > 1 ? `${u.q} × ` : ''}{stock[u.stock].tag} sent by {nameOf(u.by)}
              {u.by === node.me.id && stock[u.stock].item === 'rescue_boat' && (
                <button type="button" className="setu-link" disabled={busy} onClick={() => void act(async () => { await node.returned(u.id); return 'The boat is back and can be sent again.' })}>It came back</button>
              )}
            </span>
          ))}
          <div className="setu-actions">
            {Object.values(stock).map((s) => {
              const q = s.item === 'food_packets' ? 10 : 1
              return <button key={s.id} type="button" className="cmp-btn" disabled={busy}
                onClick={() => void act(async () => { await node.use(s.id, r.id, q); return `${node.me.name} sent ${q > 1 ? `${q} × ` : ''}${s.tag}.` })}>
                Send {q > 1 ? `${q} ` : ''}{s.item === 'food_packets' ? 'food packets' : 'boat'}
              </button>
            })}
          </div>
        </article>
      ))}
      <form className="setu-add" onSubmit={(e) => {
        e.preventDefault()
        const what = need.trim()
        if (!what) return
        setNeed('')
        void act(async () => { await node.record('need', { what, place: 'Kota' }); return `Saved on ${node.me.name}'s phone. Others see it after a meeting.` })
      }}>
        <label htmlFor="setu-need">Add a need</label>
        <input id="setu-need" value={need} maxLength={120} onChange={(e) => setNeed(e.target.value)} />
        <button type="submit" className="cmp-btn" disabled={busy || !need.trim()}>Save</button>
      </form>

      <h3>People</h3>
      {list.filter((r) => r.type === 'person').map((r) => {
        const answers = r.fields.status ?? []
        const clash = answers.length > 1
        return (
          <article key={r.id} className={`setu-row${clash ? ' is-clash' : ''}`}>
            <strong>{show(r, 'name')}</strong>
            {clash && <span className="cmp-warn"><AlertTriangle size={16} aria-hidden="true" /> Two answers. Which is right?</span>}
            {answers.map((a) => clash ? (
              <button key={a.op} type="button" className="cmp-btn setu-answer" disabled={busy} onClick={() => void act(async () => { await node.edit(r.id, 'status', a.value); return `Settled: ${String(a.value)}. The other answer stays in the record.` })}>
                {String(a.value)} <span className="cmp-muted">said {nameOf(a.by)}</span>
              </button>
            ) : <span key={a.op} className="cmp-muted">{String(a.value)}, said {nameOf(a.by)}</span>)}
            {!clash && (
              <div className="setu-actions">
                {['Found', 'Missing'].map((v) => <button key={v} type="button" className="cmp-btn" disabled={busy} onClick={() => void act(async () => { await node.edit(r.id, 'status', v); return `${node.me.name} marked ${show(r, 'name')}: ${v}.` })}>Mark {v.toLowerCase()}</button>)}
              </div>
            )}
          </article>
        )
      })}

      <h3>Supplies</h3>
      {Object.values(stock).map((s) => {
        const mine = node.held(s.id)
        const elsewhere = Object.entries(s.held).filter(([d, q]) => q > 0 && d !== node.me.id)
        const q = Math.min(mine, s.item === 'food_packets' ? 5 : 1)
        return (
          <article key={s.id} className="setu-row">
            <strong>{s.tag}</strong>
            <span className={mine ? 'cmp-ok' : 'cmp-muted'}>{mine ? `${mine} held here` : 'None held here'}</span>
            {elsewhere.map(([d, n]) => <span key={d} className="cmp-muted">{n} with {nameOf(d)}, as far as this phone knows</span>)}
            {mine > 0 && (
              <div className="setu-actions">
                {others.map((o) => <button key={o.me.id} type="button" className="cmp-btn" disabled={busy} onClick={() => void act(async () => { await node.handOver(s.id, o.me.id, q); return `Handed ${q} × ${s.tag} to ${o.me.name}. ${o.me.name} can use it once the phones meet.` })}>Give {q > 1 ? `${q} ` : ''}to {o.me.name}</button>)}
              </div>
            )}
          </article>
        )
      })}

      <h3>Meet another phone</h3>
      <div className="setu-actions">
        {others.map((o) => <button key={o.me.id} type="button" className="cmp-btn" disabled={busy} onClick={() => void act(async () => {
          const m = await meet(node, o)
          return m.sent ? `${m.sent} entries swapped with ${o.me.name} in ${(m.bytes / 1024).toFixed(1)} KB.` : `${o.me.name} already knew everything.`
        })}>{o.me.name}</button>)}
      </div>

      <h3>If this phone is taken</h3>
      <div className="setu-actions">
        <button type="button" className="cmp-btn" onClick={() => void node.lock('river stone lamp').then((v) => setLocked(v.data.slice(0, 140)))}><Lock size={16} aria-hidden="true" /> See its storage</button>
        <button type="button" className="cmp-btn" onClick={() => void node.openSealed(scenario.roof).then((c) => setContact(c ? `Reporter's number: ${String(c.phone)} (control room can read it)` : 'Reporter\'s number: this phone carries it but cannot read it.'))}>Read the reporter's number</button>
      </div>
      {locked && <code className="setu-code">{locked}…</code>}
      {contact && <p className="cmp-muted">{contact}</p>}
    </section>
  )
}

function StressTest() {
  const [results, setResults] = useState<TrialResult[]>([])
  const [running, setRunning] = useState(false)
  const run = async () => {
    setRunning(true)
    setResults([])
    const seed = Math.floor(Math.random() * 1e6)
    const out: TrialResult[] = []
    for (let i = 0; i < 5; i++) { out.push(await runTrial({ seed: seed + i })); setResults([...out]) }
    setRunning(false)
  }
  const sum = (f: (r: TrialResult) => number) => results.reduce((a, r) => a + f(r), 0)
  const same = results.filter((r) => r.setu.converged).length
  return (
    <section className="cmp-card">
      <h2>Try to break it</h2>
      <p className="cmp-muted">Runs 5 random disasters in your browser: 4 phones, wrong clocks, groups cut off, links dropping mid-message. The same events also go through a simple app where the newest edit wins.</p>
      <button type="button" className="cmp-btn cmp-btn-primary" disabled={running} onClick={() => void run()}>{running ? `Running ${results.length + 1} of 5…` : 'Run 5 random disasters'}</button>
      {results.length > 0 && (
        <table className="setu-table">
          <thead><tr><th scope="col">After {results.length}</th><th scope="col">SETU</th><th scope="col">Newest wins</th></tr></thead>
          <tbody>
            <tr><th scope="row">Updates lost</th><td>{sum((r) => r.setu.lostUpdates)}</td><td>{sum((r) => r.lastWriteWins.lostUpdates)}</td></tr>
            <tr><th scope="row">Boats promised twice</th><td>{sum((r) => r.setu.doubleAllocated)}</td><td>{sum((r) => r.lastWriteWins.doubleAllocated)}</td></tr>
          </tbody>
        </table>
      )}
      {results.length > 0 && <p className="cmp-muted">All phones ended the same in {same} of {results.length}. {sum((r) => r.cutShort)} of {sum((r) => r.meetings)} meetings were cut off. The price of safety: {sum((r) => r.setu.refusedNotHeld)} requests were refused because that phone did not hold the boat.</p>}
    </section>
  )
}

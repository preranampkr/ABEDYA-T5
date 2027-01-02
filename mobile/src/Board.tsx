// Big screen: one phone's view in large type, for a projector or a TV by screen mirroring. Judges cut
// phones off and watch the numbers; the screen code matches on every phone that is in step.
import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { first, peopleIn, promisedTwice, stageOf } from './needs'
import { phone } from './phone'
import { bearing, fixOf, metres, type Fix } from './place'
import { t } from './words'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function Board({ close }: { close: () => void }) {
  const node = phone.link!.node
  const state = node.state
  const [code, setCode] = useState('')
  const [, tick] = useState(0)
  const version = phone.version
  useEffect(() => { void node.fingerprint().then(setCode) }, [node, version])
  useEffect(() => { const i = setInterval(() => tick((n) => n + 1), 30_000); return () => clearInterval(i) }, [])

  const needs = Object.values(state.records).filter((r) => r.type === 'need')
  const count = (stage: string) => needs.filter((r) => stageOf(r, state.uses) === stage).length
  const rescued = needs.reduce((a, r) => a + (stageOf(r, state.uses) === 'done' ? Math.max(0, Number(first(r, 'rescued')) || 0) : 0), 0)
  const twice = promisedTwice(state)
  const linked = new Set([...phone.link!.peers.values()].filter((p) => p.identity).map((p) => p.identity!.id))
  const last = new Map<string, number>()
  for (const op of node.ops) last.set(op.d, Math.max(last.get(op.d) ?? 0, op.t[0]))
  const waitingPeople = needs.filter((r) => stageOf(r, state.uses) === 'waiting').reduce((a, r) => a + peopleIn(r), 0)

  return (
    <div className="cmp-app setu-board">
      <header className="setu-board-head">
        <strong>SETU · {node.me.name}</strong>
        <span>No internet used · screen code <b className="setu-board-code">{code}</b></span>
        <button className="setu-board-close" onClick={close} aria-label="Close big screen"><X size={28} /></button>
      </header>
      <div className="setu-board-tiles">
        <div className={`setu-tile ${twice ? 'is-bad' : 'is-good'}`}><b>{twice}</b><span>Boats promised twice</span></div>
        <div className="setu-tile is-bad"><b>{count('waiting')}</b><span>{t('Waiting')}{waitingPeople ? ` · ${waitingPeople} people` : ''}</span></div>
        <div className="setu-tile is-out"><b>{count('coming')}</b><span>{t('Boat on the way')}</span></div>
        <div className="setu-tile is-good"><b>{rescued}</b><span>{t('People rescued')}</span></div>
      </div>
      <div className="setu-board-cols">
        <section>
          <h2>{t('Team phones')}</h2>
          {Object.values(state.devices).map((d) => (
            <p key={d.id} className="setu-board-line">
              <span className={`setu-dot ${d.id === node.me.id || linked.has(d.id) ? 'is-on' : ''}`} aria-hidden="true" />
              <b>{d.name}</b>
              <span>{d.lost ? 'reported lost' : d.id === node.me.id ? 'this phone' : linked.has(d.id) ? 'connected now' : last.has(d.id) ? `last news ${clock(last.get(d.id)!)}` : 'no news yet'}</span>
            </p>
          ))}
        </section>
        <section>
          <h2>{t('Boats')}</h2>
          {Object.values(state.stock).map((s) => {
            const holders = Object.entries(s.held).filter(([, q]) => q > 0).map(([d, q]) => `${s.total > 1 ? `${q} ` : ''}${state.devices[d]?.name ?? '?'}`)
            const out = Object.values(state.uses).filter((u) => u.stock === s.id && !u.returned)
            return (
              <p key={s.id} className="setu-board-line">
                <b>{s.tag}</b>
                <span>{[holders.length ? `with ${holders.join(', ')}` : '', out.length ? `out: ${out.map((u) => first(state.records[u.record], 'what')).join(', ')}` : ''].filter(Boolean).join(' · ') || 'none left'}</span>
              </p>
            )
          })}
          {Object.keys(state.stock).length === 0 && <p className="setu-board-line">No boats registered yet.</p>}
        </section>
        <Plan here={phone.here} needs={needs.map((r) => [fixOf(r), stageOf(r, state.uses), first(r, 'what')] as const)} />
      </div>
    </div>
  )
}

/** Needs with a GPS position, drawn around their middle with a scale bar. Needs no map download. */
function Plan({ here, needs }: { here: Fix | null; needs: ReadonlyArray<readonly [Fix | null, string, string]> }) {
  const points = needs.filter(([f]) => f).map(([f, stage, what]) => ({ f: f!, stage, what }))
  if (points.length === 0) return <section><h2>Plan</h2><p className="setu-board-line">Needs added with a GPS position appear here.</p></section>
  const all = [...points.map((p) => p.f), ...(here ? [here] : [])]
  const centre: Fix = { lat: all.reduce((a, f) => a + f.lat, 0) / all.length, lng: all.reduce((a, f) => a + f.lng, 0) / all.length, acc: 0, at: 0 }
  const xy = (f: Fix) => {
    const m = metres(centre, f)
    const b = (bearing(centre, f) * Math.PI) / 180
    return [Math.sin(b) * m, -Math.cos(b) * m]
  }
  const span = Math.max(100, ...all.map((f) => metres(centre, f))) * 1.2
  const scale = 90 / span
  const bar = [50, 100, 200, 500, 1000, 2000, 5000, 10000].find((m) => m * scale >= 25) ?? 10000
  return (
    <section>
      <h2>Plan</h2>
      <svg viewBox="-100 -100 200 210" className="setu-plan" role="img" aria-label="Needs by position">
        <text x="0" y="-90" textAnchor="middle" className="setu-plan-n">N</text>
        {points.map(({ f, stage, what }, i) => {
          const [x, y] = xy(f)
          return <g key={i}><circle cx={x * scale} cy={y * scale} r="5" className={`setu-plan-${stage}`} /><title>{what}</title></g>
        })}
        {here && (() => { const [x, y] = xy(here); return <rect x={x * scale - 5} y={y * scale - 5} width="10" height="10" className="setu-plan-me"><title>This phone</title></rect> })()}
        <line x1="-90" x2={-90 + bar * scale} y1="100" y2="100" className="setu-plan-bar" />
        <text x="-90" y="96" className="setu-plan-n">{bar >= 1000 ? `${bar / 1000} km` : `${bar} m`}</text>
      </svg>
      <p className="setu-board-line"><span className="setu-dot is-bad" /> waiting <span className="setu-dot is-out" /> boat on the way <span className="setu-dot is-good" /> done {here && <>▪ this phone</>}</p>
    </section>
  )
}

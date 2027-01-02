// The radio and the storage. In the Android app both are native (MainActivity.kt). In a desktop
// browser, tabs of the same browser stand in for phones: open /?phone=a and /?phone=b.
export type RadioEvent =
  | { e: 'up'; peer: string; name: string; digits: string }
  | { e: 'down'; peer: string }
  | { e: 'msg'; peer: string; text: string }
  | { e: 'radio'; on: boolean; detail: string; diagnosis?: string }
  | { e: 'place'; lat?: number; lng?: number; acc?: number; problem?: string }

export interface Bridge {
  real: boolean
  send(peer: string, text: string): void
  /** Saved data, '' when there is none. Throws when it exists but cannot be opened. */
  load(): string
  save(text: string): void
  radio(on: boolean, name: string): void
  /** Battery level in percent, or -1 where it cannot be read. */
  battery(): number
  /** Carrier mode: keeps the radio on with the screen off. Does nothing in a browser. */
  carry(on: boolean): void
  /** Asks the GPS for one position; the answer comes back as a 'place' event. */
  locate(): void
  listen(handler: (event: RadioEvent) => void): void
}

interface Native {
  send(peer: string, text: string): void; load(): string; save(text: string): boolean; radio(on: boolean, name: string): void
  battery?(): number; carry?(on: boolean): void; locate?(): void
}
declare global { interface Window { SetuNative?: Native; setuEvent?: (event: RadioEvent) => void } }

function nativeBridge(native: Native): Bridge {
  return {
    real: true,
    send: (peer, text) => native.send(peer, text),
    load: () => {
      const text = native.load()
      if (text === '!') throw new Error('The saved data on this phone cannot be opened.')
      return text
    },
    save: (text) => { if (!native.save(text)) throw new Error('This phone could not save. Free some storage and try again.') },
    radio: (on, name) => native.radio(on, name),
    battery: () => native.battery?.() ?? -1,
    carry: (on) => native.carry?.(on),
    locate: () => native.locate ? native.locate() : window.setuEvent?.({ e: 'place', problem: 'Update SETU to record a position' }),
    listen: (handler) => { window.setuEvent = handler },
  }
}

type Wire = { to?: string; from: string; name: string; kind: 'here' | 'hi' | 'bye' | 'msg'; text?: string }
function tabBridge(): Bridge {
  const me = new URLSearchParams(location.search).get('phone') ?? 'a'
  const channel = new BroadcastChannel('setu-dev')
  let handler: (event: RadioEvent) => void = () => {}
  let on = false
  let name = ''
  const up = new Set<string>()
  const post = (w: Omit<Wire, 'from' | 'name'>) => channel.postMessage({ ...w, from: me, name })
  channel.onmessage = ({ data }: MessageEvent<Wire>) => {
    if (!on || (data.to && data.to !== me)) return
    const digits = String([...(me < data.from ? me + data.from : data.from + me)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 10000, 7)).padStart(4, '0')
    if (data.kind === 'bye') { if (up.delete(data.from)) handler({ e: 'down', peer: data.from }) }
    else if (data.kind === 'msg') { if (up.has(data.from)) handler({ e: 'msg', peer: data.from, text: data.text ?? '' }) }
    else {
      if (data.kind === 'here') post({ kind: 'hi', to: data.from })
      if (!up.has(data.from)) { up.add(data.from); handler({ e: 'up', peer: data.from, name: data.name, digits }) }
    }
  }
  return {
    real: false,
    send: (to, text) => post({ kind: 'msg', to, text }),
    load: () => localStorage.getItem(`setu-dev-${me}`) ?? '',
    save: (text) => localStorage.setItem(`setu-dev-${me}`, text),
    radio: (next, n) => {
      name = n
      if (next && !on) { on = true; post({ kind: 'here' }) }
      if (!next && on) { post({ kind: 'bye' }); on = false; for (const p of [...up]) { up.delete(p); handler({ e: 'down', peer: p }) } }
      handler({ e: 'radio', on, detail: on ? 'Looking for phones nearby' : '' })
    },
    battery: () => -1,
    carry: () => {},
    locate: () => navigator.geolocation.getCurrentPosition(
      (p) => handler({ e: 'place', lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      (e) => handler({ e: 'place', problem: e.message || 'No position' }),
      { enableHighAccuracy: true, timeout: 60_000 },
    ),
    listen: (h) => { handler = h },
  }
}

export const bridge: Bridge = window.SetuNative ? nativeBridge(window.SetuNative) : tabBridge()

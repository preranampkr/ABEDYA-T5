// Field-test log: the real numbers for range, connection time, sync time and battery, measured on
// the phones themselves. It keeps times, counts and battery levels only: no names of people, no needs.
import { bridge } from './bridge'

interface Meeting { peer: string; name: string; at: number; waited: number | null; sent: number; got: number; entries: number; lastEntry: number; ended: number | null }

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
const kb = (chars: number) => `${(chars / 1024).toFixed(1)} KB`
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export class FieldTest {
  meetings: Meeting[] = []
  battery: Array<[number, number]> = []
  #radioSince: number | null = null
  #lastDown: number | null = null
  #open = new Map<string, Meeting>()

  constructor() {
    this.sample()
    setInterval(() => this.sample(), 5 * 60_000)
  }
  sample() {
    const level = bridge.battery()
    if (level >= 0 && this.battery.at(-1)?.[1] !== level) this.battery.push([Date.now(), level])
  }
  radio(on: boolean) {
    if (on && this.#radioSince === null) this.#radioSince = Date.now()
    if (!on) this.#radioSince = null
  }
  /** How long this phone waited for the link: since the radio started, or since its last link dropped. */
  up(peer: string, name: string) {
    const now = Date.now()
    const from = Math.max(this.#radioSince ?? 0, this.#lastDown ?? 0)
    const m: Meeting = { peer, name, at: now, waited: from ? now - from : null, sent: 0, got: 0, entries: 0, lastEntry: now, ended: null }
    this.#open.set(peer, m)
    this.meetings.push(m)
  }
  down(peer: string) {
    const m = this.#open.get(peer)
    if (m) { m.ended = Date.now(); this.#open.delete(peer) }
    this.#lastDown = Date.now()
  }
  sent(peer: string, text: string) { const m = this.#open.get(peer); if (m) m.sent += text.length }
  got(peer: string, text: string) { const m = this.#open.get(peer); if (m) m.got += text.length }
  entries(peer: string, added: number) {
    const m = this.#open.get(peer)
    if (m) { m.entries += added; m.lastEntry = Date.now() }
  }

  /** Plain text to copy or screenshot into the deck's evidence. */
  report(device: string): string {
    const lines = [`SETU field test, ${device}, ${new Date().toLocaleDateString()}`]
    for (const m of this.meetings) {
      const parts = [`${time(m.at)} ${m.name}: connected`]
      if (m.waited !== null) parts.push(`after ${seconds(m.waited)}`)
      if (m.entries) parts.push(`${m.entries} new entries in ${seconds(m.lastEntry - m.at)}`)
      parts.push(`sent ${kb(m.sent)}, got ${kb(m.got)}`)
      parts.push(m.ended ? `link lasted ${seconds(m.ended - m.at)}` : 'still connected')
      lines.push(parts.join(', '))
    }
    if (this.meetings.length === 0) lines.push('No phones met yet.')
    const [first, last] = [this.battery[0], this.battery.at(-1)]
    if (first && last && last[0] - first[0] >= 10 * 60_000) {
      const hours = (last[0] - first[0]) / 3_600_000
      lines.push(`Battery ${first[1]}% at ${time(first[0])}, ${last[1]}% at ${time(last[0])}: ${((first[1] - last[1]) / hours).toFixed(1)}% an hour`)
    } else if (last) lines.push(`Battery ${last[1]}%. Leave the app running 10 minutes or more for a rate per hour.`)
    return lines.join('\n')
  }
}

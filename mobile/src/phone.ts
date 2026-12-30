import { SetuNode } from '../../packages/setu/index.ts'
import { SetuLink } from '../../packages/setu/link.ts'
import { bridge } from './bridge'

/** This phone: its log, its links and its radio. The screen re-reads it whenever `subscribe` fires. */
class Phone {
  link: SetuLink | null = null
  radioOn = false
  /** Whether the person wants the radio on. Off with this still true means it is starting or failed. */
  radioWanted = false
  radioDetail = ''
  diagnosis = ''
  message = ''
  problem = ''
  version = 0
  #listeners = new Set<() => void>()

  subscribe = (f: () => void) => { this.#listeners.add(f); return () => { this.#listeners.delete(f) } }
  snapshot = () => this.version
  refresh(message?: string) {
    if (message !== undefined) this.message = message
    this.version++
    this.#listeners.forEach((f) => f())
  }

  async boot() {
    bridge.listen((event) => {
      if (event.e === 'radio') { this.radioOn = event.on; this.radioDetail = event.detail; this.diagnosis = event.diagnosis ?? ''; this.refresh(); return }
      if (!this.link) return
      if (event.e === 'up') this.link.connected(event.peer, event.name, event.digits)
      if (event.e === 'down') this.link.disconnected(event.peer)
      if (event.e === 'msg') void this.link.received(event.peer, event.text).catch((e: unknown) => this.refresh((e as Error).message))
    })
    try {
      const saved = bridge.load()
      if (saved) this.#open(await SetuNode.restore(saved))
    } catch (e) { this.problem = (e as Error).message }
    this.refresh()
  }
  #open(node: SetuNode) {
    this.link = new SetuLink(node, { send: bridge.send, save: bridge.save, changed: (m) => this.refresh(m) })
    this.setRadio(true)
  }
  async create(name: string, found: boolean) {
    const node = await SetuNode.create(name)
    if (found) await node.found()
    bridge.save(await node.snapshot())
    this.#open(node)
    this.refresh(found ? 'Network started. This is the control phone.' : '')
  }
  setRadio(on: boolean) { this.radioWanted = on; bridge.radio(on, this.link?.node.me.name ?? 'SETU'); this.refresh() }
  /** Runs a change and shows what happened, including a refusal, in plain words. */
  async act(change: () => Promise<unknown>, done: string) {
    try { await this.link!.act(change); this.refresh(done) } catch (e) { this.refresh((e as Error).message) }
  }
}
export const phone = new Phone()

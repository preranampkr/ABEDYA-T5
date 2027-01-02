// Keeps this phone in step with every phone it is connected to, over any link that delivers text in
// order (Nearby Connections on Android, a browser channel in development). Links may drop at any
// moment: everything restarts from the next hello, and nothing is shared before it is saved here.
import { SetuError, b64, unb64, type Identity, type JoinBundle, type Role, type SetuNode } from './index.ts'

type Hello = ReturnType<SetuNode['hello']>
type Message =
  | { m: 'hello'; h: Hello }
  | { m: 'ops'; d: string }
  | { m: 'changed' }
  | { m: 'join'; me: Identity }
  | { m: 'welcome'; bundle: JoinBundle }
  | { m: 'refused'; why: string }

export interface Peer { id: string; name: string; digits: string; identity: Identity | null; wantsToJoin: Identity | null; refused: string }
export interface LinkOptions {
  send: (peer: string, text: string) => void
  /** Must finish before anything is shared: a phone that forgets what it promised could promise it again. */
  save: (snapshot: string) => Promise<void> | void
  changed?: (message?: string) => void
  /** Called after new entries from a phone are saved, for the field-test log. */
  received?: (peer: string, added: number) => void
}

const OPS_PER_MESSAGE = 8
// Nearby carries at most 32,768 bytes in one message. A JavaScript character becomes at most 3 bytes
// of UTF-8 (Kannada letters take 3), so 10,000 characters plus the 1-character marker always fit.
const PIECE = 10_000
const MAX_MESSAGE = 8_000_000

export class SetuLink {
  readonly node: SetuNode
  readonly peers = new Map<string, Peer>()
  #o: LinkOptions
  #partial = new Map<string, string>()
  #queue: Promise<unknown> = Promise.resolve()

  constructor(node: SetuNode, options: LinkOptions) { this.node = node; this.#o = options }

  #turn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn)
    this.#queue = run.catch(() => undefined)
    return run
  }
  /** Resolves when everything received so far has been handled. */
  async idle(): Promise<void> {
    let q
    do { q = this.#queue; await q } while (q !== this.#queue)
  }
  #send(peer: string, message: Message) {
    if (!this.peers.has(peer)) return
    const text = JSON.stringify(message)
    for (let i = 0; i < text.length;) {
      let end = Math.min(i + PIECE, text.length)
      // Never split an emoji or other character stored as two halves: half of one cannot be sent.
      const code = text.charCodeAt(end - 1)
      if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--
      this.#o.send(peer, (end < text.length ? '+' : '.') + text.slice(i, end))
      i = end
    }
  }
  #tell(except?: string) {
    for (const p of this.peers.values()) if (p.identity && p.id !== except) this.#send(p.id, { m: 'changed' })
  }
  async #save() { await this.#o.save(await this.node.snapshot()) }
  /** Names the phones whose entries the sender was only carrying, for example ", carrying news from Asha". */
  #carried(sender: string, before: Record<string, [number, string]>): string {
    const names = Object.entries(this.node.hello().have)
      .filter(([d, [n]]) => d !== sender && n > (before[d]?.[0] ?? 0))
      .map(([d]) => this.node.state.devices[d]?.name ?? 'another phone')
    return names.length ? `, carrying news from ${[...new Set(names)].join(', ')}` : ''
  }
  /**
   * Runs a change made on this phone and saves it. If saving fails the change is undone, so it can
   * never be shared: a phone that restarts without it could promise the same boat again.
   */
  async #commit<T>(change: () => Promise<T>): Promise<T> {
    const before = this.node.written
    const result = await change()
    try { await this.#save() } catch (e) { await this.node.discardOwnAfter(before); throw e }
    return result
  }

  /** Runs a change made on this phone, saves it, then lets connected phones know. */
  act<T>(change: () => Promise<T>): Promise<T> {
    return this.#turn(async () => {
      const result = await this.#commit(change)
      this.#tell()
      this.#o.changed?.()
      return result
    })
  }
  connected(id: string, name: string, digits = '') {
    this.#partial.delete(id)
    this.peers.set(id, { id, name, digits, identity: null, wantsToJoin: null, refused: '' })
    if (this.node.root) this.#send(id, { m: 'hello', h: this.node.hello() })
    this.#o.changed?.()
  }
  disconnected(id: string) {
    this.peers.delete(id)
    this.#partial.delete(id)
    this.#o.changed?.()
  }
  /** On a phone with no network yet. The person first compares the digits on both screens. */
  askToJoin(id: string) { this.#send(id, { m: 'join', me: this.node.me }) }
  /** On a coordinator's phone, after comparing the digits. */
  approve(id: string, role: Role = 'volunteer'): Promise<void> {
    return this.#turn(async () => {
      const peer = this.peers.get(id)
      if (!peer?.wantsToJoin) return
      const joining = peer.wantsToJoin
      const bundle = await this.#commit(() => this.node.enrol(joining, role))
      this.#send(id, { m: 'welcome', bundle })
      peer.identity = peer.wantsToJoin
      peer.wantsToJoin = null
      this.#send(id, { m: 'hello', h: this.node.hello() })
      this.#tell(id)
      this.#o.changed?.()
    })
  }

  received(id: string, piece: string): Promise<void> {
    return this.#turn(async () => {
      const peer = this.peers.get(id)
      if (!peer) return
      const text = (this.#partial.get(id) ?? '') + piece.slice(1)
      if (text.length > MAX_MESSAGE) { this.#partial.delete(id); return }
      if (piece[0] === '+') { this.#partial.set(id, text); return }
      this.#partial.delete(id)
      try { await this.#handle(peer, JSON.parse(text) as Message) } catch (e) {
        // Anything unexpected from another phone is ignored; a refusal is explained to it.
        if (e instanceof SetuError) this.#send(id, { m: 'refused', why: e.message })
      }
    })
  }
  async #handle(peer: Peer, message: Message) {
    switch (message.m) {
      case 'hello': {
        if (!this.node.root) return
        peer.identity = null
        peer.identity = await this.node.trust(message.h)
        peer.refused = ''
        const ops = this.node.missingFor(message.h)
        for (let i = 0; i < ops.length; i += OPS_PER_MESSAGE) {
          this.#send(peer.id, { m: 'ops', d: b64(await this.node.pack(peer.identity, ops.slice(i, i + OPS_PER_MESSAGE))) })
        }
        this.#o.changed?.()
        return
      }
      case 'ops': {
        if (!peer.identity) return
        const before = this.node.hello().have
        const { added } = await this.node.receive(await this.node.unpack(peer.identity, unb64(message.d)))
        if (!added) return
        await this.#save()
        this.#tell(peer.id)
        this.#o.received?.(peer.id, added)
        this.#o.changed?.(`${added} new ${added === 1 ? 'entry' : 'entries'} from ${peer.identity.name}${this.#carried(peer.identity.id, before)}`)
        return
      }
      case 'changed':
        if (this.node.root) this.#send(peer.id, { m: 'hello', h: this.node.hello() })
        return
      case 'join':
        if (!this.node.root) throw new SetuError('not_enrolled', 'This phone has not joined a network either.')
        if (this.node.state.devices[this.node.me.id]?.role !== 'coordinator') throw new SetuError('forbidden', 'Only the control phone can add phones.')
        peer.wantsToJoin = message.me
        this.#o.changed?.()
        return
      case 'welcome':
        if (this.node.root) return
        await this.node.join(message.bundle)
        await this.#save()
        for (const p of this.peers.values()) this.#send(p.id, { m: 'hello', h: this.node.hello() })
        this.#o.changed?.('Joined the network')
        return
      case 'refused':
        peer.refused = String(message.why).slice(0, 200)
        this.#o.changed?.()
    }
  }
}

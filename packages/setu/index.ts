// SETU (सेतु, "bridge"): coordination that keeps working when no server can be reached.
//
// Every phone keeps an append-only log of signed operations. When two phones meet they swap the
// operations the other is missing; the screen is computed from the log, so phones holding the same
// log show the same thing. Three rules carry the guarantees:
//   1. Nothing is overwritten. An edit names the values it replaces; two edits that had not seen
//      each other are both kept and shown as a conflict for a person. Clocks never pick a winner.
//   2. Every unit of stock is held by exactly one phone, and only the holder may use it or hand it
//      over. That is why two teams cannot promise the same boat, however long they are apart.
//   3. Sensitive details are encrypted to coordinators; phones that carry them cannot read them.
// Limits are listed in docs/SETU.md. No dependencies: Web Crypto, in browsers and Node.

export type Role = 'coordinator' | 'volunteer'
export type RecordType = 'need' | 'person' | 'shelter'
export type Value = string | number | boolean | null

interface Sealed { e: string; w: Record<string, string>; c: string }
export interface Identity { id: string; name: string; sign: string; box: string }

type Body =
  | { k: 'enrol'; device: Identity; role: Role }
  | { k: 'record'; type: RecordType; fields: Record<string, Value>; sealed?: Sealed }
  | { k: 'edit'; r: string; f: string; v: Value; o: string[] }
  | { k: 'stock'; tag: string; item: string; q: number }
  | { k: 'move'; s: string; q: number; to: string }
  | { k: 'use'; s: string; q: number; r: string }
  | { k: 'back'; u: string }
  | { k: 'lost'; device: string; n: number }

/** One operation: device, number on that device, logical time, hash of its previous one, body, signature. */
export interface Op { d: string; n: number; t: [number, number]; p: string; b: Body; s: string }

export interface FieldValue { op: string; value: Value; by: string; at: number }
export interface SetuRecord {
  id: string; type: RecordType; by: string; at: number; hasSealed: boolean
  /** One value normally; more than one means phones disagreed while apart. */
  fields: Record<string, FieldValue[]>
  /** Every value ever written, oldest first, including replaced ones. */
  history: Record<string, FieldValue[]>
  uses: string[]
}
export interface Use { id: string; stock: string; q: number; record: string; by: string; at: number; returned: boolean }
export interface Stock { id: string; tag: string; item: string; total: number; held: Record<string, number>; duplicateTag: boolean }
export interface DeviceInfo extends Identity {
  role: Role; lost: boolean; lostAfter: number | null
  /** The phone that added this one, and that phone's entry number when it did. */
  enrolledBy: string; enrolledAt: number
  /** Added by a phone after it was reported lost: treated as lost from the start. */
  revoked: boolean
}
export interface SetuState {
  devices: Record<string, DeviceInfo>
  records: Record<string, SetuRecord>
  stock: Record<string, Stock>
  uses: Record<string, Use>
  /** Operations that broke a rule (a tampered app). Kept as evidence, never applied. */
  rejected: Array<{ op: string; why: string }>
  /** Operations by a phone after it was reported lost. Applied, but a person should check them. */
  suspect: string[]
}

export class SetuError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const EC = 'P-256'
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const
type Bytes = Uint8Array<ArrayBuffer>
// Taken from the runtime's own signatures, so this file type-checks in the browser and in Node.
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>
interface KeyPair { publicKey: Key; privateKey: Key }
type Jwk = Record<string, unknown>

export function b64(bytes: Uint8Array): string {
  let s = ''
  for (const x of bytes) s += String.fromCharCode(x)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
export function unb64(text: string): Bytes {
  const s = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}
async function hash(text: string, chars: number): Promise<string> {
  return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))).slice(0, chars)
}
async function aesSeal(key: Key, data: Bytes): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data))
  const out = new Uint8Array(12 + ct.length)
  out.set(iv)
  out.set(ct, 12)
  return out
}
async function aesOpen(key: Key, data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12)))
}
const importBox = (raw: string) => crypto.subtle.importKey('raw', unb64(raw), { name: 'ECDH', namedCurve: EC }, false, [])
const importSign = (raw: string) => crypto.subtle.importKey('raw', unb64(raw), { name: 'ECDSA', namedCurve: EC }, false, ['verify'])
/** ECDH agreement, then HKDF, so the raw shared point is never used as a key. */
async function agree(priv: Key, pub: string, purpose: string): Promise<Key> {
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: await importBox(pub) }, priv, 256)
  const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(`setu.v1.${purpose}`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export const opId = (op: Pick<Op, 'd' | 'n'>) => `${op.d}.${op.n}`
const signed = (op: Omit<Op, 's'>) => JSON.stringify([op.d, op.n, op.t, op.p, op.b])
const chainHash = (op: Op) => hash(signed(op) + op.s, 16)
const compare = (a: Op, b: Op) => a.t[0] - b.t[0] || a.t[1] - b.t[1] || (a.d < b.d ? -1 : a.d > b.d ? 1 : a.n - b.n)
const wholeNumber = (q: unknown): q is number => Number.isSafeInteger(q) && (q as number) > 0
const validTime = (t: unknown): t is [number, number] =>
  Array.isArray(t) && t.length === 2 && t.every((x) => Number.isSafeInteger(x) && x >= 0)
/** A phone's own entries must move forward in time; an earlier-dated one could rewrite what others already acted on. */
const after = (t: [number, number], prev: [number, number]) => t[0] > prev[0] || (t[0] === prev[0] && t[1] > prev[1])

/** Computes what the screen shows from a log. Same operations in, same state out. */
export function fold(ops: Iterable<Op>): SetuState {
  const s: SetuState = { devices: {}, records: {}, stock: {}, uses: {}, rejected: [], suspect: [] }
  const tags = new Map<string, Stock>()
  const sorted = [...ops].sort(compare)
  for (const op of sorted) {
    const id = opId(op)
    const b = op.b
    const reject = (why: string) => { s.rejected.push({ op: id, why }) }
    const author = s.devices[op.d]
    const isCoordinator = author?.role === 'coordinator'
    switch (b.k) {
      case 'enrol':
        s.devices[b.device.id] ??= { ...b.device, role: b.role, lost: false, lostAfter: null, enrolledBy: op.d, enrolledAt: op.n, revoked: false }
        break
      case 'record': {
        const fields: SetuRecord['fields'] = {}
        const history: SetuRecord['history'] = {}
        for (const [f, value] of Object.entries(b.fields)) {
          const v = { op: id, value, by: op.d, at: op.t[0] }
          fields[f] = [v]
          history[f] = [v]
        }
        s.records[id] = { id, type: b.type, by: op.d, at: op.t[0], hasSealed: Boolean(b.sealed), fields, history, uses: [] }
        break
      }
      case 'edit': {
        const record = s.records[b.r]
        if (!record) { reject('edits an unknown record'); break }
        const replaced = new Set(b.o)
        const v = { op: id, value: b.v, by: op.d, at: op.t[0] }
        record.fields[b.f] = [...(record.fields[b.f] ?? []).filter((x) => !replaced.has(x.op)), v]
        ;(record.history[b.f] ??= []).push(v)
        break
      }
      case 'stock': {
        if (!isCoordinator || !wholeNumber(b.q)) { reject('stock is added by coordinators, in whole numbers'); break }
        const twin = tags.get(b.tag)
        if (twin) twin.duplicateTag = true
        s.stock[id] = { id, tag: b.tag, item: b.item, total: b.q, held: { [op.d]: b.q }, duplicateTag: Boolean(twin) }
        tags.set(b.tag, twin ?? s.stock[id])
        break
      }
      case 'move':
      case 'use': {
        const stock = s.stock[b.s]
        if (!stock || !wholeNumber(b.q) || (stock.held[op.d] ?? 0) < b.q) { reject('uses stock this phone did not hold'); break }
        if (b.k === 'move' && !s.devices[b.to]) { reject('hands stock to an unknown phone'); break }
        if (b.k === 'use' && !s.records[b.r]) { reject('sends stock to an unknown record'); break }
        stock.held[op.d] -= b.q
        if (b.k === 'move') stock.held[b.to] = (stock.held[b.to] ?? 0) + b.q
        else {
          s.uses[id] = { id, stock: b.s, q: b.q, record: b.r, by: op.d, at: op.t[0], returned: false }
          s.records[b.r].uses.push(id)
        }
        break
      }
      case 'back': {
        const use = s.uses[b.u]
        if (!use || use.by !== op.d || use.returned) { reject('returns something this phone did not send out'); break }
        use.returned = true
        s.stock[use.stock].held[op.d] += use.q
        break
      }
      case 'lost': {
        const device = s.devices[b.device]
        if (!isCoordinator || !device) { reject('only a coordinator reports a phone lost'); break }
        device.lost = true
        device.lostAfter = Math.min(device.lostAfter ?? Infinity, b.n)
        break
      }
    }
  }
  // A phone added by a lost phone after the loss is not trusted, nor anything it added in turn. The
  // loss report may arrive after the enrolment, so this is decided on the whole log, not in order.
  for (let changed = true; changed;) {
    changed = false
    for (const d of Object.values(s.devices)) {
      const enroller = s.devices[d.enrolledBy]
      if (d.revoked || d.enrolledBy === d.id || enroller?.lostAfter == null || d.enrolledAt <= enroller.lostAfter) continue
      d.revoked = true
      d.lost = true
      d.lostAfter = 0
      changed = true
    }
  }
  for (const op of sorted) {
    const lostAfter = s.devices[op.d]?.lostAfter
    if (lostAfter != null && op.n > lostAfter) s.suspect.push(opId(op))
  }
  return s
}

interface Hello { id: string; have: Record<string, [number, string]>; cert: Op }
export interface JoinBundle { root: string; ops: Op[] }
interface Keys { sign: KeyPair; box: KeyPair }
export interface Vault { v: 1; salt: string; rounds: number; data: string }
const VAULT_ROUNDS = 600_000

async function vaultKey(passphrase: string, salt: Bytes, rounds: number) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export class SetuNode {
  readonly me: Identity
  /** The first coordinator's phone. Everyone's trust starts here. */
  root = ''
  /** Phones seen with two different histories (copied, or restored from an old backup). */
  readonly forked = new Set<string>()
  #keys: Keys
  #logs = new Map<string, Op[]>()
  #heads = new Map<string, string>()
  #clock: [number, number] = [0, 0]
  #now: () => number
  #cache: SetuState | null = null
  #queue: Promise<unknown> = Promise.resolve()
  #verify = new Map<string, Key>()
  #links = new Map<string, Key>()

  private constructor(me: Identity, keys: Keys, now: () => number) { this.me = me; this.#keys = keys; this.#now = now }

  static async create(name: string, now: () => number = Date.now): Promise<SetuNode> {
    const sign = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: EC }, true, ['sign', 'verify'])
    const box = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: EC }, true, ['deriveBits'])
    const raw = async (k: Key) => b64(new Uint8Array(await crypto.subtle.exportKey('raw', k)))
    const keys = { sign: await raw(sign.publicKey), box: await raw(box.publicKey) }
    return new SetuNode({ id: await hash(keys.sign + keys.box, 16), name, ...keys }, { sign, box }, now)
  }

  get ops(): Op[] { return [...this.#logs.values()].flat() }
  get state(): SetuState { return (this.#cache ??= fold(this.ops)) }
  /** A fingerprint of everything on screen. Equal fingerprints mean the phones agree. */
  fingerprint(): Promise<string> { return hash(JSON.stringify(this.state), 12) }

  /** Local writes and incoming operations take turns, so a check and the write it allows cannot be split. */
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn)
    this.#queue = run.catch(() => undefined)
    return run
  }
  #accept(op: Op, head: string) {
    const log = this.#logs.get(op.d) ?? []
    log.push(op)
    this.#logs.set(op.d, log)
    this.#heads.set(op.d, head)
    this.#cache = null
  }
  async #write(b: Body): Promise<string> {
    const wall = this.#now()
    this.#clock = wall > this.#clock[0] ? [wall, 0] : [this.#clock[0], this.#clock[1] + 1]
    const unsigned = { d: this.me.id, n: (this.#logs.get(this.me.id)?.length ?? 0) + 1, t: this.#clock, p: this.#heads.get(this.me.id) ?? '', b }
    const s = b64(new Uint8Array(await crypto.subtle.sign(SIGN, this.#keys.sign.privateKey, enc.encode(signed(unsigned)))))
    const op: Op = { ...unsigned, s }
    this.#accept(op, await chainHash(op))
    return opId(op)
  }
  /** This phone's own entry count; pass it to `discardOwnAfter` to undo what follows. */
  get written(): number { return this.#logs.get(this.me.id)?.length ?? 0 }
  /**
   * Forgets this phone's own entries after the first `keep`, when saving them failed. Only safe for
   * entries that were never sent: SetuLink saves before it shares, so a failed save is never sent.
   */
  discardOwnAfter(keep: number): Promise<void> {
    return this.#exclusive(async () => {
      const log = this.#logs.get(this.me.id)
      if (!log || log.length <= keep) return
      log.length = keep
      if (keep) this.#heads.set(this.me.id, await chainHash(log[keep - 1]))
      else {
        this.#logs.delete(this.me.id)
        this.#heads.delete(this.me.id)
        if (this.root === this.me.id) this.root = '' // the network was never started
      }
      this.#cache = null
    })
  }
  #requireCoordinator() {
    if (this.state.devices[this.me.id]?.role !== 'coordinator') throw new SetuError('forbidden', 'Only a coordinator can do this.')
  }

  // ---- Membership (done face to face, before or during the emergency) ----

  /** Starts a network with this phone as its first coordinator. */
  found(): Promise<string> {
    return this.#exclusive(async () => {
      if (this.root) throw new SetuError('already_joined', 'This phone already belongs to a network.')
      this.root = this.me.id
      return this.#write({ k: 'enrol', device: this.me, role: 'coordinator' })
    })
  }
  /** Adds a phone and returns what it needs to join (shown as a QR code or sent over the same link). */
  enrol(device: Identity, role: Role): Promise<JoinBundle> {
    return this.#exclusive(async () => {
      this.#requireCoordinator()
      if (await hash(device.sign + device.box, 16) !== device.id) throw new SetuError('bad_identity', 'This phone\'s keys do not match its id.')
      if (!this.state.devices[device.id]) await this.#write({ k: 'enrol', device, role })
      return { root: this.root, ops: this.ops.sort(compare) }
    })
  }
  async join(bundle: JoinBundle): Promise<void> {
    if (this.root) throw new SetuError('already_joined', 'This phone already belongs to a network.')
    this.root = bundle.root
    await this.receive(bundle.ops)
    if (!this.state.devices[this.me.id]) throw new SetuError('not_enrolled', 'The bundle does not include this phone.')
  }
  /** Phones that know this will not sync with it. Stock it held stays frozen until a person finds it. */
  reportLost(device: string): Promise<string> {
    return this.#exclusive(async () => {
      this.#requireCoordinator()
      return this.#write({ k: 'lost', device, n: this.#logs.get(device)?.length ?? 0 })
    })
  }

  // ---- Records ----

  /** `sensitive` (phone number, medical details) can be read by coordinators only, not even by this phone. */
  record(type: RecordType, fields: Record<string, Value>, sensitive?: Record<string, Value>): Promise<string> {
    return this.#exclusive(async () => {
      const sealed = sensitive ? await this.#seal(sensitive) : undefined
      return this.#write({ k: 'record', type, fields, ...(sealed ? { sealed } : {}) })
    })
  }
  /** Replaces the value(s) this phone currently shows. Choosing one of two conflicting values settles them. */
  edit(record: string, field: string, value: Value): Promise<string> {
    return this.#exclusive(async () => {
      const r = this.state.records[record]
      if (!r) throw new SetuError('not_found', 'This phone does not have that record.')
      return this.#write({ k: 'edit', r: record, f: field, v: value, o: (r.fields[field] ?? []).map((v) => v.op) })
    })
  }
  async #seal(data: Record<string, Value>): Promise<Sealed> {
    const content = crypto.getRandomValues(new Uint8Array(32))
    const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: EC }, true, ['deriveBits'])
    const w: Record<string, string> = {}
    for (const c of Object.values(this.state.devices).filter((d) => d.role === 'coordinator' && !d.lost)) {
      w[c.id] = b64(await aesSeal(await agree(eph.privateKey, c.box, 'seal'), content))
    }
    const key = await crypto.subtle.importKey('raw', content, 'AES-GCM', false, ['encrypt'])
    return { e: b64(new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey))), w, c: b64(await aesSeal(key, enc.encode(JSON.stringify(data)))) }
  }
  /** The sensitive details, or null when this phone may not read them. */
  async openSealed(record: string): Promise<Record<string, Value> | null> {
    const op = this.ops.find((o) => opId(o) === record)
    const sealed = op?.b.k === 'record' ? op.b.sealed : undefined
    const mine = sealed?.w[this.me.id]
    if (!sealed || !mine) return null
    const content = await aesOpen(await agree(this.#keys.box.privateKey, sealed.e, 'seal'), unb64(mine))
    const key = await crypto.subtle.importKey('raw', content, 'AES-GCM', false, ['decrypt'])
    return JSON.parse(dec.decode(await aesOpen(key, unb64(sealed.c)))) as Record<string, Value>
  }

  // ---- Stock: one holder at a time ----

  addStock(tag: string, item: string, q: number): Promise<string> {
    return this.#exclusive(async () => {
      this.#requireCoordinator()
      if (!wholeNumber(q)) throw new SetuError('invalid', 'The quantity must be a whole number above zero.')
      if (Object.values(this.state.stock).some((s) => s.tag === tag)) throw new SetuError('duplicate_tag', `${tag} is already registered.`)
      return this.#write({ k: 'stock', tag, item, q })
    })
  }
  held(stock: string): number { return this.state.stock[stock]?.held[this.me.id] ?? 0 }
  #requireHeld(stock: string, q: number) {
    const s = this.state.stock[stock]
    if (!s) throw new SetuError('not_found', 'This phone does not know that stock.')
    if (!wholeNumber(q)) throw new SetuError('invalid', 'The quantity must be a whole number above zero.')
    if (this.held(stock) >= q) return
    const holders = Object.entries(s.held).filter(([d, n]) => n > 0 && d !== this.me.id).map(([d]) => this.state.devices[d]?.name ?? d)
    throw new SetuError('not_held', holders.length
      ? `This phone does not hold ${q > 1 ? `${q} × ` : ''}${s.tag}. Last known holder: ${holders.join(', ')}.`
      : `No ${s.tag} left.`)
  }
  /** Sends stock to a need. Works with no connection, because nobody else can spend what this phone holds. */
  use(stock: string, record: string, q = 1): Promise<string> {
    return this.#exclusive(async () => {
      this.#requireHeld(stock, q)
      if (!this.state.records[record]) throw new SetuError('not_found', 'This phone does not have that record.')
      return this.#write({ k: 'use', s: stock, q, r: record })
    })
  }
  /** Hands stock to another phone. This phone gives it up at once; the other can use it when the entry reaches it. */
  handOver(stock: string, to: string, q = 1): Promise<string> {
    return this.#exclusive(async () => {
      this.#requireHeld(stock, q)
      const device = this.state.devices[to]
      if (!device || device.lost || to === this.me.id) throw new SetuError('invalid', 'Stock can only go to another working phone in this network.')
      return this.#write({ k: 'move', s: stock, q, to })
    })
  }
  /** A boat came back: the phone that sent it holds it again. */
  returned(use: string): Promise<string> {
    return this.#exclusive(async () => {
      const u = this.state.uses[use]
      if (!u || u.by !== this.me.id || u.returned) throw new SetuError('invalid', 'Only the phone that sent it can mark it returned, once.')
      return this.#write({ k: 'back', u: use })
    })
  }

  // ---- Sync ----

  #publicKeyOf(device: string): Identity | null {
    return this.state.devices[device] ?? null
  }
  async #valid(op: Op, author: Identity): Promise<boolean> {
    let key = this.#verify.get(author.id)
    if (!key) { key = await importSign(author.sign); this.#verify.set(author.id, key) }
    return crypto.subtle.verify(SIGN, key, unb64(op.s), enc.encode(signed(op)))
  }
  /** Checks and stores operations from another phone. Unsigned, altered or out-of-order ones are dropped. */
  receive(ops: Op[]): Promise<{ added: number; refused: number }> {
    return this.#exclusive(async () => {
      let added = 0
      let refused = 0
      for (const op of ops) {
        try {
          const count = this.#logs.get(op.d)?.length ?? 0
          if (op.n <= count) {
            const mine = this.#logs.get(op.d)![op.n - 1]
            // A different entry under the same number, properly signed: two phones share one identity.
            const author = this.#publicKeyOf(op.d)
            if (mine && mine.s !== op.s && signed(mine) !== signed(op) && author && await this.#valid(op, author)) this.forked.add(op.d)
            continue
          }
          const genesis = op.b.k === 'enrol' && op.d === this.root && op.n === 1 && op.b.device.id === this.root
          const author = genesis && op.b.k === 'enrol' ? op.b.device : this.#publicKeyOf(op.d)
          const prev = this.#logs.get(op.d)?.[count - 1]
          if (!author || op.n !== count + 1 || !validTime(op.t) || (prev && !after(op.t, prev.t)) || !(await this.#valid(op, author))) { refused++; continue }
          if (op.p !== (this.#heads.get(op.d) ?? '')) { this.forked.add(op.d); refused++; continue }
          if (op.b.k === 'enrol') {
            const byCoordinator = genesis || this.state.devices[op.d]?.role === 'coordinator'
            if (!byCoordinator || await hash(op.b.device.sign + op.b.device.box, 16) !== op.b.device.id) { refused++; continue }
          }
          this.#accept(op, await chainHash(op))
          if (op.t[0] > this.#clock[0] || (op.t[0] === this.#clock[0] && op.t[1] > this.#clock[1])) this.#clock = [op.t[0], op.t[1]]
          added++
        } catch { refused++ }
      }
      return { added, refused }
    })
  }
  /** First message of a meeting: how far this phone's log goes, and proof that it belongs here. */
  hello(): Hello {
    const cert = this.ops.find((o) => o.b.k === 'enrol' && o.b.device.id === this.me.id)
    if (!cert) throw new SetuError('not_enrolled', 'This phone has not joined a network.')
    const have: Hello['have'] = {}
    for (const [d, log] of this.#logs) have[d] = [log.length, this.#heads.get(d)!]
    return { id: this.me.id, have, cert }
  }
  /** The other phone's identity, if a coordinator known here enrolled it and it was not reported lost. */
  async trust(h: Hello): Promise<Identity> {
    const known = this.state.devices[h.id]
    if (known?.revoked) throw new SetuError('lost_device', `${known.name} was added by a phone after it was reported lost. Nothing was shared.`)
    if (known?.lost) throw new SetuError('lost_device', `${known.name} was reported lost. Nothing was shared.`)
    if (known) return known
    const enroller = this.state.devices[h.cert.d]
    if (h.cert.b.k !== 'enrol' || h.cert.b.device.id !== h.id || enroller?.role !== 'coordinator' || !(await this.#valid(h.cert, enroller)) ||
      await hash(h.cert.b.device.sign + h.cert.b.device.box, 16) !== h.id) {
      throw new SetuError('unknown_device', 'This phone is not part of the network. Nothing was shared.')
    }
    if (enroller.lostAfter != null && h.cert.n > enroller.lostAfter) {
      throw new SetuError('lost_device', `${h.cert.b.device.name} was added by a phone after it was reported lost. Nothing was shared.`)
    }
    return h.cert.b.device
  }
  /** What the other phone is missing, oldest first, so a meeting cut short still leaves a usable log. */
  missingFor(h: Hello): Op[] {
    // The hello is not signed, so a different head proves nothing by itself. Send our signed entry at
    // that number instead: the other phone checks it in `receive` and flags a copy only on real evidence.
    const evidence: Op[] = []
    for (const [d, [n, head]] of Object.entries(h.have)) {
      const log = this.#logs.get(d)
      if (log?.length === n && n > 0 && this.#heads.get(d) !== head) evidence.push(log[n - 1])
    }
    return [...evidence, ...this.ops.filter((o) => o.n > (h.have[o.d]?.[0] ?? 0)).sort(compare)]
  }
  async #link(peer: Identity): Promise<Key> {
    let key = this.#links.get(peer.id)
    if (!key) { key = await agree(this.#keys.box.privateKey, peer.box, 'link'); this.#links.set(peer.id, key) }
    return key
  }
  /** Encrypts operations so only that phone can read the message. */
  async pack(peer: Identity, ops: Op[]): Promise<Bytes> {
    return aesSeal(await this.#link(peer), enc.encode(JSON.stringify(ops.map((o) => [o.d, o.n, o.t, o.p, o.b, o.s]))))
  }
  async unpack(peer: Identity, message: Bytes): Promise<Op[]> {
    const rows = JSON.parse(dec.decode(await aesOpen(await this.#link(peer), message))) as Array<[string, number, [number, number], string, Body, string]>
    return rows.map(([d, n, t, p, b, s]) => ({ d, n, t, p, b, s }))
  }

  // ---- On the phone's storage ----

  /** Everything on this phone, private keys included, in plain text. Only for storage that encrypts it. */
  async snapshot(): Promise<string> {
    const jwk = (k: Key) => crypto.subtle.exportKey('jwk', k)
    return JSON.stringify({
      me: this.me, root: this.root, clock: this.#clock, ops: this.ops.sort(compare),
      keys: [await jwk(this.#keys.sign.publicKey), await jwk(this.#keys.sign.privateKey), await jwk(this.#keys.box.publicKey), await jwk(this.#keys.box.privateKey)],
    })
  }
  static async restore(snapshot: string, now: () => number = Date.now): Promise<SetuNode> {
    const p = JSON.parse(snapshot) as { me: Identity; root: string; clock: [number, number]; ops: Op[]; keys: [Jwk, Jwk, Jwk, Jwk] }
    const load = (k: Jwk, name: string, use: Array<'sign' | 'verify' | 'deriveBits'>) => crypto.subtle.importKey('jwk', k, { name, namedCurve: EC }, true, use)
    const node = new SetuNode(p.me, {
      sign: { publicKey: await load(p.keys[0], 'ECDSA', ['verify']), privateKey: await load(p.keys[1], 'ECDSA', ['sign']) },
      box: { publicKey: await load(p.keys[2], 'ECDH', []), privateKey: await load(p.keys[3], 'ECDH', ['deriveBits']) },
    }, now)
    node.root = p.root
    const { refused } = await node.receive(p.ops)
    if (refused) throw new SetuError('damaged', 'The saved data on this phone is damaged.')
    node.#clock = p.clock
    return node
  }
  /** The snapshot, encrypted with a passphrase. */
  async lock(passphrase: string): Promise<Vault> {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    return { v: 1, salt: b64(salt), rounds: VAULT_ROUNDS, data: b64(await aesSeal(await vaultKey(passphrase, salt, VAULT_ROUNDS), enc.encode(await this.snapshot()))) }
  }
  static async unlock(vault: Vault, passphrase: string, now: () => number = Date.now): Promise<SetuNode> {
    let text: string
    try {
      text = dec.decode(await aesOpen(await vaultKey(passphrase, unb64(vault.salt), vault.rounds), unb64(vault.data)))
    } catch { throw new SetuError('wrong_passphrase', 'Wrong passphrase.') }
    return SetuNode.restore(text, now)
  }
}

export interface Meeting { sent: number; bytes: number; complete: boolean }
const OPS_PER_MESSAGE = 4

/**
 * Two phones meet. `budget` is how many bytes get through before the link drops; whatever arrived
 * is kept and the next meeting carries on from there. The transport (Bluetooth, Wi-Fi Direct, a
 * shared hotspot) only has to deliver these messages.
 */
export async function meet(a: SetuNode, b: SetuNode, budget = Infinity): Promise<Meeting> {
  const ha = a.hello()
  const hb = b.hello()
  const [idB, idA] = [await a.trust(hb), await b.trust(ha)]
  let bytes = enc.encode(JSON.stringify(ha)).length + enc.encode(JSON.stringify(hb)).length
  let sent = 0
  if (bytes > budget) return { sent, bytes: budget, complete: false }
  const queues = [
    { from: a, to: b, peer: idB, me: idA, ops: a.missingFor(hb) },
    { from: b, to: a, peer: idA, me: idB, ops: b.missingFor(ha) },
  ]
  while (queues.some((q) => q.ops.length)) {
    for (const q of queues) {
      const batch = q.ops.splice(0, OPS_PER_MESSAGE)
      if (!batch.length) continue
      const message = await q.from.pack(q.peer, batch)
      if (bytes + message.length > budget) return { sent, bytes: budget, complete: false }
      bytes += message.length
      sent += (await q.to.receive(await q.to.unpack(q.me, message))).added
    }
  }
  return { sent, bytes, complete: true }
}

// ---- Bridge to ABHEDYA ----

export interface AbhedyaUpload { key: string; label: string; report: Record<string, unknown> }

/**
 * The ABHEDYA reports for a need: one as first written, and one for each later change to what is
 * happening, because ABHEDYA adds changed stories as new reports and never overwrites. The key and
 * the content come from the signed entry alone, so whichever phone finds signal sends exactly the
 * same thing and the server keeps one. NIRIKSHA and TATPAR then treat it like any other report.
 * The reporter's number is not included: the phone carrying the entry cannot read it.
 */
export function abhedyaUploads(record: SetuRecord, authorName: (device: string) => string): AbhedyaUpload[] {
  if (record.type !== 'need') return []
  // Only what someone entered is sent. Nothing is filled in: a guessed urgency, place or position
  // would be scored by TATPAR and matched by NIRIKSHA as if a person had said it.
  const text = (f: string) => {
    const v = record.history[f]?.[0]?.value
    return v == null ? '' : String(v).trim()
  }
  const lat = coordinate(record.history.lat?.[0]?.value, 90)
  const lng = coordinate(record.history.lng?.[0]?.value, 180)
  const located = lat !== null && lng !== null && !(lat === 0 && lng === 0)
  // A fix from the phone's own GPS carries its accuracy in metres; typed coordinates have none.
  const accuracy = coordinate(record.history.acc?.[0]?.value, 100_000)
  const gps = located && accuracy !== null && accuracy > 0
  const urgency = text('urgency')
  const needs = text('needs').split(',').map((x) => x.trim()).filter(Boolean)
  return (record.history.what ?? []).map((v) => ({
    key: `abh-setu-${v.op}`,
    label: `SETU: ${String(v.value)}`,
    report: {
      // ABHEDYA requires a category; "other" says nobody chose one. Urgency left out gets the server's default.
      reportType: 'sos', category: text('category') || 'other', ...(urgency ? { urgency } : {}),
      assistanceNeeds: needs,
      summary: String(v.value), details: `${String(v.value)} (Recorded offline by ${authorName(v.by)}, SETU entry ${v.op})`,
      location: {
        label: text('place'), locality: text('locality'), taluk: text('taluk'), district: text('district'),
        // The phone's GPS: "device", with its accuracy. Typed: "manual". With no position, "unverified".
        latitude: located ? lat : null, longitude: located ? lng : null,
        source: gps ? 'device' : located ? 'manual' : 'unverified', ...(gps ? { accuracyM: Math.round(accuracy) } : {}),
      },
      // ABHEDYA requires a contact; SETU phones cannot read it, so this says so and asks not to be called.
      reporter: { name: 'Reported through SETU', phone: 'Held by SETU coordinator', contactPreference: 'none' },
    },
  }))
}

function coordinate(value: Value | undefined, limit: number): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null
}

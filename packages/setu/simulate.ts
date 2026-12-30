// The split-and-merge test: phones in groups that cannot reach each other, everyone editing the same
// records and spending the same stock, links that drop mid-message, then everyone meets. The same
// story is replayed on a simple "last write wins" app to show what goes wrong without SETU's rules.
import { SetuError, SetuNode, meet } from './index.ts'

export interface TrialOptions { phones?: number; steps?: number; boats?: number; seed?: number }
export interface TrialResult {
  phones: number; entries: number; splits: number; meetings: number; cutShort: number
  setu: { converged: boolean; lostUpdates: number; doubleAllocated: number; conflictsShown: number; refusedNotHeld: number; avgMeetingBytes: number; bytesPerEntry: number }
  lastWriteWins: { lostUpdates: number; doubleAllocated: number }
}

export function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The comparison app: each phone keeps the newest value per key and trusts its own copy of the stock list. */
interface Cell { id: number; value: string; at: number; seen: Set<number> }
class NaivePhone {
  cells = new Map<string, Cell>()
  put(key: string, value: string, at: number, id: number) {
    const old = this.cells.get(key)
    this.cells.set(key, { id, value, at, seen: new Set([...(old ? [...old.seen, old.id] : [])]) })
  }
  merge(other: NaivePhone, lost: Set<number>) {
    for (const [key, theirs] of other.cells) {
      const mine = this.cells.get(key)
      if (mine && mine.id !== theirs.id) {
        const [winner, loser] = mine.at > theirs.at || (mine.at === theirs.at && mine.id > theirs.id) ? [mine, theirs] : [theirs, mine]
        if (!winner.seen.has(loser.id)) lost.add(loser.id)
        this.cells.set(key, winner)
      } else if (!mine) this.cells.set(key, theirs)
    }
  }
}

export async function runTrial({ phones = 4, steps = 160, boats = 6, seed = 1 }: TrialOptions = {}): Promise<TrialResult> {
  const rnd = random(seed)
  const pick = <T,>(list: T[]): T => list[Math.floor(rnd() * list.length)]
  let time = 1_800_000_000_000
  const skew = Array.from({ length: phones }, () => Math.floor((rnd() - 0.5) * 7_200_000)) // clocks up to an hour wrong
  const nodes: SetuNode[] = []
  for (let i = 0; i < phones; i++) nodes.push(await SetuNode.create(`Phone ${i + 1}`, () => time + skew[i]))
  await nodes[0].found()
  for (const n of nodes.slice(1)) await n.join(await nodes[0].enrol(n.me, 'volunteer'))
  const naive = nodes.map(() => new NaivePhone())

  const stock: string[] = []
  for (let i = 0; i < boats; i++) {
    const id = await nodes[0].addStock(`BOAT-${i + 1}`, 'rescue_boat', 1)
    stock.push(id)
    if (i % phones) await nodes[0].handOver(id, nodes[i % phones].me.id)
  }
  const records: string[] = []
  for (let i = 0; i < 6; i++) records.push(await nodes[0].record('need', { what: `House ${i + 1}`, status: 'open' }))
  for (const n of nodes.slice(1)) await meet(nodes[0], n)

  const written: string[] = []
  const naiveLost = new Set<number>()
  const sentTo = new Map<string, Set<string>>() // naive: boat -> phones that sent it
  let writeId = 0
  let refusedNotHeld = 0
  let meetings = 0
  let cutShort = 0
  let bytes = 0
  let sent = 0
  let splits = 0
  let groups = nodes.map(() => 0)

  for (let step = 0; step < steps; step++) {
    time += 30_000
    if (step % 40 === 0) { splits++; groups = nodes.map(() => Math.floor(rnd() * 3)) }
    const i = Math.floor(rnd() * phones)
    const node = nodes[i]
    const roll = rnd()
    if (roll < 0.45) {
      const r = pick(records)
      const value = `update ${step}`
      written.push(await node.edit(r, 'status', value))
      naive[i].put(`record:${r}`, value, time + skew[i], ++writeId)
    } else if (roll < 0.7) {
      const s = pick(stock)
      const r = pick(records)
      try { await node.use(s, r) } catch (e) {
        if (!(e instanceof SetuError) || e.code !== 'not_held') throw e
        refusedNotHeld++
      }
      if (!naive[i].cells.has(`stock:${s}`)) { // looks free on this phone
        naive[i].put(`stock:${s}`, r, time + skew[i], ++writeId)
        sentTo.set(s, (sentTo.get(s) ?? new Set()).add(node.me.id))
      }
    } else if (roll < 0.76) {
      const mine = stock.filter((s) => node.held(s) > 0)
      if (mine.length) await node.handOver(pick(mine), pick(nodes.filter((n) => n !== node)).me.id)
    } else {
      const near = nodes.map((_, j) => j).filter((j) => j !== i && groups[j] === groups[i])
      if (!near.length) continue
      const j = pick(near)
      const m = await meet(node, nodes[j], rnd() < 0.4 ? 600 + Math.floor(rnd() * 3000) : Infinity)
      meetings++
      bytes += m.bytes
      sent += m.sent
      if (!m.complete) cutShort++
      naive[i].merge(naive[j], naiveLost)
      naive[j].merge(naive[i], naiveLost)
    }
  }
  // Signal returns: everyone meets everyone, twice, so news travels all the way round.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < phones; i++) for (let j = i + 1; j < phones; j++) {
      await meet(nodes[i], nodes[j])
      naive[i].merge(naive[j], naiveLost)
      naive[j].merge(naive[i], naiveLost)
    }
  }

  const prints = await Promise.all(nodes.map((n) => n.fingerprint()))
  // Every phone is audited, against the list of writes kept outside the phones.
  let lostUpdates = 0
  let doubleAllocated = 0
  for (const n of nodes) {
    const kept = new Set(Object.values(n.state.records).flatMap((r) => Object.values(r.history).flat().map((v) => v.op)))
    lostUpdates = Math.max(lostUpdates, written.filter((w) => !kept.has(w)).length)
    const perStock = Object.values(n.state.stock).map((s) => Object.values(n.state.uses).filter((u) => u.stock === s.id && !u.returned).reduce((a, u) => a + u.q, 0) - s.total)
    doubleAllocated = Math.max(doubleAllocated, perStock.filter((over) => over > 0).length + n.state.rejected.length)
  }
  const last = nodes[0]
  return {
    phones, entries: last.ops.length, splits, meetings, cutShort,
    setu: {
      converged: new Set(prints).size === 1, lostUpdates, doubleAllocated, refusedNotHeld,
      conflictsShown: Object.values(last.state.records).filter((r) => r.fields.status.length > 1).length,
      avgMeetingBytes: Math.round(bytes / Math.max(1, meetings)), bytesPerEntry: Math.round(bytes / Math.max(1, sent)),
    },
    lastWriteWins: { lostUpdates: naiveLost.size, doubleAllocated: [...sentTo.values()].filter((d) => d.size > 1).length },
  }
}

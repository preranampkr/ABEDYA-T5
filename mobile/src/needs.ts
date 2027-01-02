// What the screens work out about needs, from the log alone.
import type { SetuRecord, SetuState } from '../../packages/setu/index.ts'

export const first = (r: SetuRecord, f: string) => String(r.fields[f]?.[0]?.value ?? '')

/** Where a need stands: nobody is on the way, a boat is on the way, or it is over. */
export type NeedStage = 'waiting' | 'coming' | 'done'
export function stageOf(r: SetuRecord, uses: SetuState['uses']): NeedStage {
  const status = r.fields.status ?? []
  if (status.length === 1 && ['Rescued', 'Closed'].includes(String(status[0].value))) return 'done'
  return r.uses.some((u) => !uses[u].returned) ? 'coming' : 'waiting'
}
export const peopleIn = (r: SetuRecord) => Math.max(0, Math.floor(Number(first(r, 'people')) || 0))
export const since = (ms: number) => {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`
}
/** Waiting needs first, most people then longest waiting; then those with a boat on the way; then the finished ones. */
export function ordered(needs: SetuRecord[], uses: SetuState['uses']) {
  const rank: Record<NeedStage, number> = { waiting: 0, coming: 1, done: 2 }
  return [...needs].sort((a, b) => {
    const [sa, sb] = [stageOf(a, uses), stageOf(b, uses)]
    if (sa !== sb) return rank[sa] - rank[sb]
    if (sa === 'waiting' && peopleIn(a) !== peopleIn(b)) return peopleIn(b) - peopleIn(a)
    return sa === 'done' ? b.at - a.at : a.at - b.at
  })
}

/** Boats counted in more than one place: held by a phone plus out on jobs must equal the boats that exist. */
export function promisedTwice(state: SetuState): number {
  let bad = 0
  for (const s of Object.values(state.stock)) {
    const held = Object.values(s.held).reduce((a, q) => a + q, 0)
    const out = Object.values(state.uses).filter((u) => u.stock === s.id && !u.returned).reduce((a, u) => a + u.q, 0)
    if (held + out !== s.total) bad++
  }
  return bad
}

// What the SETU phone screens work out from the log: order of needs, the boat check, distances.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SetuNode } from '../packages/setu/index.ts'
import { ordered, promisedTwice, stageOf } from '../mobile/src/needs.ts'
import { fixOf, fromHere, metres } from '../mobile/src/place.ts'

async function control() {
  const node = await SetuNode.create('Control')
  await node.found()
  return node
}

test('waiting needs come first, most people then longest waiting; finished ones last', async () => {
  const n = await control()
  const old = await n.record('need', { what: 'Old, 2 people', people: 2 })
  const big = await n.record('need', { what: 'Newer, 9 people', people: 9 })
  const none = await n.record('need', { what: 'No count' })
  const done = await n.record('need', { what: 'Done', people: 20 })
  await n.edit(done, 'status', 'Rescued')
  const boat = await n.addStock('Boat 1', 'rescue_boat', 1)
  const coming = await n.record('need', { what: 'Boat going', people: 50 })
  await n.use(boat, coming)
  const { records, uses } = n.state
  assert.deepEqual(ordered(Object.values(records), uses).map((r) => r.id), [big, old, none, coming, done])
  assert.equal(stageOf(records[coming], uses), 'coming')
  assert.equal(stageOf(records[done], uses), 'done')
})

test('two phones apart answer differently: the need is not treated as finished', async () => {
  const n = await control()
  const r = await n.record('need', { what: 'Roof' })
  const s = n.state.records[r]
  s.fields.status = [{ op: 'a', value: 'Rescued', by: 'x', at: 1 }, { op: 'b', value: 'Still there', by: 'y', at: 2 }]
  assert.equal(stageOf(s, n.state.uses), 'waiting')
})

test('the boat check counts every boat once, whether held, handed over or out on a job', async () => {
  const n = await control()
  const boat = await n.addStock('Boat 1', 'rescue_boat', 1)
  await n.addStock('Rice', 'food', 40)
  assert.equal(promisedTwice(n.state), 0)
  const r = await n.record('need', { what: 'Roof' })
  await n.use(boat, r)
  assert.equal(promisedTwice(n.state), 0)
  // A screen built from a broken log would show the boat in two places.
  const broken = structuredClone(n.state)
  broken.stock[boat].held[n.me.id] = 1
  assert.equal(promisedTwice(broken), 1)
})

test('distance and direction from this phone, with no map', async () => {
  const n = await control()
  const r = await n.record('need', { what: 'Roof', lat: 9.9400, lng: 76.2673, acc: 10 })
  const here = { lat: 9.9312, lng: 76.2673, acc: 8, at: 0 }
  const there = fixOf(n.state.records[r])
  assert.ok(Math.abs(metres(here, there) - 979) < 5)
  assert.equal(fromHere(here, there), '980 m north of you')
  assert.equal(fromHere(here, { ...here, lat: 9.9313 }), 'right here')
  const typed = await n.record('need', { what: 'x', lat: 0, lng: 0 })
  assert.equal(fixOf(n.state.records[typed]), null)
})

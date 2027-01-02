// SETU over a link that behaves like a radio: ordered text pieces, and it can drop at any moment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SetuNode } from '../packages/setu/index.ts'
import { SetuLink } from '../packages/setu/link.ts'

/** Phones and the wires between them. A wire can be told to die after some number of pieces. */
async function lab(...names) {
  const phones = {}
  const wires = new Map()
  const key = (a, b) => [a, b].sort().join('-')
  for (const name of names) {
    const phone = { name, disk: '', saves: 0 }
    phone.boot = (node) => {
      phone.link = new SetuLink(node, {
        send: (peer, piece) => {
          const w = wires.get(key(name, peer))
          if (!w) return
          if (w.left-- <= 0) { cut(name, peer); return }
          assert.ok(Buffer.byteLength(piece, 'utf8') <= 32_768, 'fits one radio message, counted in bytes')
          void phones[peer].link.received(name, piece)
        },
        save: (s) => { phone.disk = s; phone.saves++ },
        changed: (m) => { if (m) phone.said = m },
      })
      phone.node = node
    }
    phone.boot(await SetuNode.create(name))
    phones[name] = phone
  }
  const near = (a, b, left = Infinity) => {
    wires.set(key(a, b), { left })
    phones[a].link.connected(b, b, '4821')
    phones[b].link.connected(a, a, '4821')
  }
  const cut = (a, b) => { wires.delete(key(a, b)); phones[a].link.disconnected(b); phones[b].link.disconnected(a) }
  const settle = async () => { for (let i = 0; i < 40; i++) for (const p of Object.values(phones)) await p.link.idle() }
  const same = async (...who) => assert.equal(new Set(await Promise.all(who.map((w) => phones[w].node.fingerprint()))).size, 1, `${who} agree`)
  const join = async (control, name) => {
    near(control, name)
    phones[name].link.askToJoin(control)
    await settle()
    await phones[control].link.approve(name)
    await settle()
    assert.ok(phones[name].node.root, `${name} joined`)
  }
  return { phones, near, cut, settle, same, join }
}

test('three phones join, then a change reaches a phone two hops away', async () => {
  const { phones, near, cut, settle, same, join } = await lab('Control', 'Asha', 'Ravi')
  const { Control, Ravi } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Asha')
  await join('Control', 'Ravi')
  cut('Control', 'Ravi')
  near('Asha', 'Ravi')
  await settle()
  const need = await Ravi.link.act(() => Ravi.node.record('need', { what: '3 people on a roof' }))
  await settle()
  assert.ok(Control.node.state.records[need], 'Ravi to Asha to Control')
  await same('Control', 'Asha', 'Ravi')
})

test('a carrier phone: Control and Asha never meet, Ravi walks between them with news and a boat', async () => {
  const { phones, near, cut, settle, same, join } = await lab('Control', 'Ravi', 'Asha')
  const { Control, Ravi, Asha } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Ravi')
  await join('Control', 'Asha')
  cut('Control', 'Ravi')
  cut('Control', 'Asha')
  // Asha, at the far camp, records a need. Only Ravi will ever see both phones, one at a time.
  const need = await Asha.link.act(() => Asha.node.record('need', { what: '3 people on a roof' }))
  near('Asha', 'Ravi'); await settle(); cut('Asha', 'Ravi')
  near('Ravi', 'Control'); await settle()
  assert.ok(Control.node.state.records[need], 'the need crossed on Ravi')
  assert.match(Control.said, /from Ravi, carrying news from Asha/)
  // Control hands the boat to Asha; Ravi carries the hand-over back.
  const boat = await Control.link.act(() => Control.node.addStock('Boat 1', 'rescue_boat', 1))
  await Control.link.act(() => Control.node.handOver(boat, Asha.node.me.id))
  await settle(); cut('Ravi', 'Control')
  await assert.rejects(Ravi.link.act(() => Ravi.node.use(boat, need)), (e) => e.code === 'not_held')
  near('Ravi', 'Asha'); await settle()
  await Asha.link.act(() => Asha.node.use(boat, need))
  await settle(); cut('Ravi', 'Asha')
  near('Ravi', 'Control'); await settle()
  await same('Control', 'Ravi', 'Asha')
  assert.equal(Object.keys(Control.node.state.uses).length, 1, 'one boat, one job, seen by all three')
})

test('one boat: the hand-over is only usable once it arrives, and never by both', async () => {
  const { phones, near, cut, settle, same, join } = await lab('Control', 'Asha')
  const { Control, Asha } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Asha')
  const boat = await Control.link.act(() => Control.node.addStock('Boat 1', 'rescue_boat', 1))
  const need = await Control.link.act(() => Control.node.record('need', { what: 'Roof' }))
  await settle()
  cut('Control', 'Asha')
  await Control.link.act(() => Control.node.handOver(boat, Asha.node.me.id))
  await assert.rejects(Control.link.act(() => Control.node.use(boat, need)), (e) => e.code === 'not_held')
  await assert.rejects(Asha.link.act(() => Asha.node.use(boat, need)), (e) => e.code === 'not_held')
  near('Control', 'Asha')
  await settle()
  await Asha.link.act(() => Asha.node.use(boat, need))
  await settle()
  await same('Control', 'Asha')
  assert.equal(Object.keys(Control.node.state.uses).length, 1)
})

test('the link dies after every possible number of messages; reconnecting always finishes the job', async () => {
  for (let left = 0; left <= 12; left++) {
    const { phones, near, cut, settle, same, join } = await lab('Control', 'Asha')
    const { Control, Asha } = phones
    await Control.link.act(() => Control.node.found())
    await join('Control', 'Asha')
    cut('Control', 'Asha')
    for (let i = 0; i < 30; i++) {
      await Control.link.act(() => Control.node.record('need', { what: `House ${i}` }))
      if (i % 3 === 0) await Asha.link.act(() => Asha.node.record('need', { what: `Asha ${i}` }))
    }
    near('Control', 'Asha', left)
    await settle()
    if (left < 4) assert.notEqual(await Control.node.fingerprint(), await Asha.node.fingerprint(), 'it really was cut short')
    cut('Control', 'Asha')
    near('Control', 'Asha')
    await settle()
    await same('Control', 'Asha')
    assert.equal(Object.keys(Asha.node.state.records).length, 40)
  }
})

test('a phone that restarts still knows what it promised', async () => {
  const { phones, near, cut, settle, same, join } = await lab('Control', 'Asha')
  const { Control, Asha } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Asha')
  const boat = await Control.link.act(() => Control.node.addStock('Boat 1', 'rescue_boat', 1))
  const need = await Control.link.act(() => Control.node.record('need', { what: 'Roof' }))
  await Control.link.act(() => Control.node.use(boat, need))
  cut('Control', 'Asha')
  Control.boot(await SetuNode.restore(Control.disk))
  await assert.rejects(Control.link.act(() => Control.node.use(boat, need)), (e) => e.code === 'not_held')
  await Control.link.act(() => Control.node.record('need', { what: 'After restart' }))
  near('Control', 'Asha')
  await settle()
  await same('Control', 'Asha')
  assert.equal(Asha.node.forked.size, 0)
})

test('if saving fails, the change is not shared', async () => {
  const { phones, settle, join } = await lab('Control', 'Asha')
  const { Control, Asha } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Asha')
  const failing = new SetuLink(Control.node, { send: () => assert.fail('nothing may be sent'), save: () => { throw new Error('disk full') } })
  failing.peers.set('Asha', { id: 'Asha', name: 'Asha', digits: '', identity: Asha.node.me, wantsToJoin: null, refused: '' })
  await assert.rejects(failing.act(() => Control.node.record('need', { what: 'x' })), /disk full/)
  await settle()
  assert.equal(Object.keys(Asha.node.state.records).length, 0)
})

test('strangers get an explanation and nothing else; only a coordinator can add phones', async () => {
  const { phones, near, settle, join } = await lab('Control', 'Asha', 'Stranger', 'Newcomer')
  const { Control, Asha, Stranger, Newcomer } = phones
  await Control.link.act(() => Control.node.found())
  await Control.link.act(() => Control.node.record('need', { what: 'Secret place' }))
  await join('Control', 'Asha')
  await Stranger.link.act(() => Stranger.node.found())
  near('Asha', 'Stranger')
  near('Asha', 'Newcomer')
  Newcomer.link.askToJoin('Asha')
  await Asha.link.received('Stranger', '.not json')
  await settle()
  assert.match(Stranger.link.peers.get('Asha').refused, /not part of the network/)
  assert.match(Newcomer.link.peers.get('Asha').refused, /Only the control phone/)
  assert.equal(Object.keys(Stranger.node.state.records).length, 0)
  assert.equal(Newcomer.node.ops.length, 0)
})

test('if saving fails, the change is undone and never shared later', async () => {
  const { phones, near, settle, same, join } = await lab('Control', 'Asha')
  const { Control, Asha } = phones
  await Control.link.act(() => Control.node.found())
  await join('Control', 'Asha')
  const boat = await Control.link.act(() => Control.node.addStock('Boat 1', 'rescue_boat', 1))
  const need = await Control.link.act(() => Control.node.record('need', { what: 'Roof' }))
  const before = Control.node.written
  const healthy = Control.link
  const failing = new SetuLink(Control.node, { send: () => assert.fail('nothing may be sent'), save: () => { throw new Error('disk full') } })
  await assert.rejects(failing.act(() => Control.node.use(boat, need)), /disk full/)
  assert.equal(Control.node.written, before, 'the unsaved entry is gone')
  assert.equal(Control.node.held(boat), 1, 'the boat was not promised')
  // A later hello from Asha must not carry it, and the next real change continues the chain.
  Control.link = healthy
  near('Control', 'Asha')
  await settle()
  await Control.link.act(() => Control.node.use(boat, need))
  await settle()
  await same('Control', 'Asha')
  assert.equal(Object.keys(Asha.node.state.uses).length, 1)
  assert.equal(Asha.node.forked.size, 0)
  assert.equal(Control.node.ops.filter((o) => o.b.k === 'use').length, 1)
  // After a restart from disk, the phone holds exactly what it saved.
  const restored = await SetuNode.restore(Control.disk)
  assert.equal(restored.held(boat), 0)
})

test('long messages in Kannada and with emoji fit the radio and arrive whole', async () => {
  const { phones, settle, same, join } = await lab('Control', 'Asha')
  const { Control, Asha } = phones
  await Control.link.act(() => Control.node.found())
  const story = 'ಮನೆಯೊಳಗೆ ನೀರು ಬರುತ್ತಿದೆ, ಅಜ್ಜಿ ಒಬ್ಬರೇ ಇದ್ದಾರೆ 🚣 '.repeat(400)
  for (let i = 0; i < 6; i++) await Control.link.act(() => Control.node.record('need', { what: `${i} ${story}` }))
  await join('Control', 'Asha') // the welcome bundle carries every entry, in many pieces
  await settle()
  await same('Control', 'Asha')
  assert.equal(Object.keys(Asha.node.state.records).length, 6)
  assert.ok(Object.values(Asha.node.state.records).every((r) => String(r.fields.what[0].value).endsWith(story)))
})

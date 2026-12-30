// SETU: phones coordinating with no server. Uses real keys, signatures and encryption; only the
// radio link is simulated. The last test sends SETU needs to ABHEDYA's real database functions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SetuNode, abhedyaUploads, meet } from '../packages/setu/index.ts'
import { runTrial } from '../packages/setu/simulate.ts'
import { createTestDb } from './support/supabaseTestDb.mjs'
import { classify, createOutbox } from '../src/features/companion/outbox.ts'

async function team(...names) {
  const [control, ...rest] = await Promise.all(names.map((n) => SetuNode.create(n)))
  await control.found()
  for (const n of rest) await n.join(await control.enrol(n.me, 'volunteer'))
  for (const n of rest) await meet(control, n)
  return [control, ...rest]
}
const need = (extra = {}) => ({ what: 'Three people on a roof', place: 'Near the temple', locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi',
  lat: 13.5232, lng: 74.7069, category: 'flooding', urgency: 'critical', needs: 'rescue', ...extra })
const allMeet = async (nodes) => { for (let r = 0; r < 2; r++) for (const a of nodes) for (const b of nodes) if (a !== b) await meet(a, b) }
const refuses = (code) => (e) => e.code === code

test('two phones apart mark the same person found and missing: both are kept until a person decides', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const person = await control.record('person', { name: 'Suresh', status: 'missing' })
  await allMeet([control, asha, ravi])
  await asha.edit(person, 'status', 'found, at the school')
  await ravi.edit(person, 'status', 'still missing, searched the school')
  await allMeet([control, asha, ravi])
  const shown = control.state.records[person].fields.status.map((v) => v.value).sort()
  assert.deepEqual(shown, ['found, at the school', 'still missing, searched the school'])
  await control.edit(person, 'status', 'found, confirmed by phone')
  await allMeet([control, asha, ravi])
  for (const n of [control, asha, ravi]) {
    assert.deepEqual(n.state.records[person].fields.status.map((v) => v.value), ['found, confirmed by phone'])
    assert.equal(n.state.records[person].history.status.length, 4, 'every earlier value is still on record')
  }
})

test('one boat, two teams apart: only the phone holding it can send it', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const boat = await control.addStock('BOAT-1', 'rescue_boat', 1)
  const house = await control.record('need', need())
  await control.handOver(boat, asha.me.id)
  await allMeet([control, asha, ravi])
  await assert.rejects(ravi.use(boat, house), (e) => e.code === 'not_held' && /Asha/.test(e.message))
  await assert.rejects(control.use(boat, house), refuses('not_held'))
  const trip = await asha.use(boat, house)
  await assert.rejects(asha.use(boat, house), refuses('not_held'))
  await asha.returned(trip)
  await asha.handOver(boat, ravi.me.id)
  await assert.rejects(ravi.use(boat, house), refuses('not_held'), 'not Ravi\'s until the handover reaches him')
  await meet(asha, ravi)
  await ravi.use(boat, house)
})

test('two taps at the same instant cannot spend the same stock twice', async () => {
  const [control] = await team('Control', 'Asha')
  const food = await control.addStock('FOOD', 'food_packets', 10)
  const house = await control.record('need', need())
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => control.use(food, house, 4)))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2)
  assert.equal(control.held(food), 2)
  await assert.rejects(control.use(food, house, -5), refuses('invalid'))
  await assert.rejects(control.use(food, house, 0.5), refuses('invalid'))
})

test('split-and-merge: 12 random stories, links cut mid-message, wrong clocks', async () => {
  let naiveLost = 0
  let naiveDouble = 0
  let cut = 0
  for (let seed = 1; seed <= 12; seed++) {
    const r = await runTrial({ seed, phones: 3 + (seed % 4) })
    assert.equal(r.setu.converged, true, `seed ${seed}: every phone ends the same`)
    assert.equal(r.setu.lostUpdates, 0, `seed ${seed}: no lost updates`)
    assert.equal(r.setu.doubleAllocated, 0, `seed ${seed}: nothing sent twice`)
    naiveLost += r.lastWriteWins.lostUpdates
    naiveDouble += r.lastWriteWins.doubleAllocated
    cut += r.cutShort
  }
  assert.ok(cut > 0, 'some meetings really were cut short')
  assert.ok(naiveLost > 0 && naiveDouble > 0, 'the same stories do break a last-write-wins app, so the test can detect failure')
})

test('a meeting cut short keeps what arrived and the next one carries on', async () => {
  const [control, asha] = await team('Control', 'Asha')
  for (let i = 0; i < 20; i++) await control.record('need', need({ what: `House ${i}` }))
  const first = await meet(control, asha, 6000)
  assert.equal(first.complete, false)
  const got = Object.keys(asha.state.records).length
  assert.ok(got > 0 && got < 20, `${got} of 20 arrived`)
  assert.equal((await meet(control, asha)).complete, true)
  assert.equal(await control.fingerprint(), await asha.fingerprint())
  assert.equal((await meet(control, asha)).sent, 0, 'nothing is sent again')
})

test('news travels through a phone in between', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const r = await ravi.record('need', need())
  await meet(ravi, asha)
  await meet(asha, control)
  assert.ok(control.state.records[r])
})

test('strangers, altered entries and lost phones get nothing in', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const [other, stranger] = await team('Other control', 'Stranger')
  await assert.rejects(meet(asha, stranger), refuses('unknown_device'))
  await assert.rejects(meet(asha, other), refuses('unknown_device'))
  await assert.rejects(stranger.enrol(asha.me, 'coordinator'), refuses('forbidden'))

  await ravi.record('need', need())
  const [op] = ravi.missingFor(asha.hello())
  const altered = { ...op, b: { ...op.b, fields: { ...op.b.fields, what: 'All safe' } } }
  assert.deepEqual(await asha.receive([altered]), { added: 0, refused: 1 })
  assert.deepEqual(await asha.receive([{ ...op, s: 'nonsense!' }]), { added: 0, refused: 1 })
  assert.deepEqual(await asha.receive([op]), { added: 1, refused: 0 })

  await control.reportLost(ravi.me.id)
  await meet(control, asha)
  await assert.rejects(meet(asha, ravi), refuses('lost_device'))
  await assert.rejects(asha.reportLost(control.me.id), refuses('forbidden'))
})

test('what a tampered app writes is kept as evidence but moves no stock, on every phone alike', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const boat = await control.addStock('BOAT-1', 'rescue_boat', 1)
  const house = await control.record('need', need())
  await allMeet([control, asha, ravi])
  // Ravi's app has its own check removed; the entry is properly signed.
  Object.defineProperty(ravi, 'held', { value: () => 1 })
  const fake = await ravi.use(boat, house)
  await allMeet([control, asha, ravi])
  for (const n of [control, asha, ravi]) assert.deepEqual(n.state.rejected.map((r) => r.op), [fake])
  assert.equal(control.state.stock[boat].held[control.me.id], 1)
  await control.use(boat, house)
})

test('a copied phone is noticed', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const copy = await SetuNode.unlock(await asha.lock('river stone lamp'), 'river stone lamp')
  await asha.record('need', need({ what: 'From the real phone' }))
  await copy.record('need', need({ what: 'From the copy' }))
  await meet(asha, control)
  await meet(copy, ravi)
  await meet(control, ravi)
  assert.ok(control.forked.has(asha.me.id) || ravi.forked.has(asha.me.id))
})

test('a seized phone: storage is unreadable without the passphrase, and unlocked it still hides contacts', async () => {
  const [control, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const r = await asha.record('need', need(), { phone: '+919000000321', medical: 'insulin' })
  await allMeet([control, asha, ravi])
  assert.deepEqual(await control.openSealed(r), { phone: '+919000000321', medical: 'insulin' })
  assert.equal(await ravi.openSealed(r), null)
  assert.equal(await asha.openSealed(r), null, 'not even the phone that typed it')
  assert.ok(!JSON.stringify(ravi.ops).includes('9000000321'))
  const vault = await ravi.lock('river stone lamp')
  assert.ok(!JSON.stringify(vault).includes('temple'))
  await assert.rejects(SetuNode.unlock(vault, 'guess'), refuses('wrong_passphrase'))
  const back = await SetuNode.unlock(vault, 'river stone lamp')
  assert.equal(await back.fingerprint(), await ravi.fingerprint())
  await back.record('need', need({ what: 'Written after unlocking' }))
  await meet(back, control)
  assert.equal(await back.fingerprint(), await control.fingerprint())
})

test('two phones find signal: ABHEDYA gets each need once, and a changed story as a second report', async (tt) => {
  const t = await createTestDb()
  tt.after(() => t.db.close())
  const [, asha, ravi] = await team('Control', 'Asha', 'Ravi')
  const r = await asha.record('need', need(), { phone: '+919000000321' })
  await asha.edit(r, 'what', 'Eight people on a roof, water rising')
  await meet(asha, ravi)

  const upload = async (node, user) => {
    const box = createOutbox(null)
    const name = (d) => node.state.devices[d].name
    for (const u of abhedyaUploads(node.state.records[r], name)) box.add({ kind: 'report', body: { action: 'report', report: u.report }, key: u.key }, 'public', u.label)
    const result = await box.flush(async (item) => {
      const { data, error } = await t.rpc(user, 'ops_submit_report', { p_idempotency_key: item.key, p_report: item.body.report, p_simulation_run_id: null })
      if (error) return classify(500, { error: error.message })
      // Another phone's account already sent this exact entry: that is success for SETU.
      if (data.code === 'idempotency_key_reused' && data.details.storedHash === data.details.requestHash) return classify(200, data)
      return classify(data.ok ? 200 : 409, data.ok ? data : { error: data.message })
    })
    assert.deepEqual(result, { sent: 2, refused: 0, waiting: 0 }, JSON.stringify(box.list()))
  }
  await upload(ravi, await t.createUser({ displayName: 'Phone of Ravi' }))
  await upload(asha, await t.createUser({ displayName: 'Phone of Asha' }))
  const rows = await t.query('select summary from public.sanket_reports order by id')
  assert.deepEqual(rows.map((x) => x.summary), ['Three people on a roof', 'Eight people on a roof, water rising'])
  assert.ok(!JSON.stringify(await t.query('select * from public.sanket_report_contacts')).includes('9000000321'))
})

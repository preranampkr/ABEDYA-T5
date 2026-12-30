// The practice scenario: four phones on the Udupi coast after the towers go down. Real SETU phones
// with real keys and encryption; only the radio link is simulated.
import { SetuNode, meet } from '../../../packages/setu/index.ts'

export interface Scenario { phones: SetuNode[]; boat: string; food: string; roof: string; school: string; suresh: string }
export interface StoryStep { phone: number; title: string; run: (s: Scenario) => Promise<string> }

const CONTROL = 0
const ASHA = 1
const RAVI = 2
const MEERA = 3

export async function createScenario(): Promise<Scenario> {
  const phones = await Promise.all(['Control room', 'Asha', 'Ravi', 'Meera'].map((n) => SetuNode.create(n)))
  const [control, ...field] = phones
  await control.found()
  for (const p of field) await p.join(await control.enrol(p.me, 'volunteer'))
  const boat = await control.addStock('Boat KOTA-1', 'rescue_boat', 1)
  const food = await control.addStock('Food packets', 'food_packets', 40)
  await control.handOver(boat, phones[ASHA].me.id)
  await control.handOver(food, phones[MEERA].me.id, 25)
  const place = { locality: 'Kota', taluk: 'Brahmavar', district: 'Udupi' }
  const roof = await control.record('need', { what: '3 people on a roof', place: 'Behind the temple', ...place, lat: 13.5232, lng: 74.7069, category: 'flooding', urgency: 'critical', needs: 'rescue' },
    { phone: '+91 90000 00321' })
  const school = await control.record('need', { what: '12 families need food', place: 'Government school', ...place, lat: 13.5251, lng: 74.7112, category: 'food_water', urgency: 'high', needs: 'food_water' })
  const suresh = await control.record('person', { name: 'Suresh, 62', status: 'Missing' })
  for (const p of field) await meet(control, p)
  return { phones, boat, food, roof, school, suresh }
}

export const STORY: StoryStep[] = [
  { phone: ASHA, title: 'Asha sends her boat to the roof', run: async (s) => {
    await s.phones[ASHA].use(s.boat, s.roof)
    return 'Asha sent the boat with no signal. Nobody else knows yet.'
  } },
  { phone: RAVI, title: 'Ravi, far away, tries to send the same boat', run: async (s) => {
    try { await s.phones[RAVI].use(s.boat, s.school) } catch (e) { return `Refused. ${(e as Error).message}` }
    return 'Something is wrong: this should have been refused.'
  } },
  { phone: RAVI, title: 'Ravi marks Suresh found. Meera marks him still missing', run: async (s) => {
    await s.phones[RAVI].edit(s.suresh, 'status', 'Found at the school')
    await s.phones[MEERA].edit(s.suresh, 'status', 'Still missing, not at the school')
    return 'Two phones now disagree, and neither knows it.'
  } },
  { phone: MEERA, title: 'Ravi and Meera pass each other. The link drops', run: async (s) => {
    const m = await meet(s.phones[RAVI], s.phones[MEERA], 700)
    return m.complete ? 'They finished in time.' : `Cut off after ${m.bytes} bytes. Nothing broke; next time carries on.`
  } },
  { phone: MEERA, title: 'They meet again', run: async (s) => {
    const m = await meet(s.phones[RAVI], s.phones[MEERA])
    return `${m.sent} entries swapped in ${(m.bytes / 1024).toFixed(1)} KB. Both answers about Suresh are kept, and Meera is asked to look.`
  } },
  { phone: CONTROL, title: 'Everyone gets back to the control room', run: async (s) => {
    for (let round = 0; round < 2; round++) for (const p of s.phones.slice(1)) await meet(s.phones[CONTROL], p)
    return 'All four phones now show exactly the same thing.'
  } },
  { phone: CONTROL, title: 'The control room settles it', run: async (s) => {
    await s.phones[CONTROL].edit(s.suresh, 'status', 'Found at the school (confirmed)')
    for (const p of s.phones.slice(1)) await meet(s.phones[CONTROL], p)
    return 'One answer everywhere. The earlier answers stay in the record.'
  } },
]

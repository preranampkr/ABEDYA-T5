// TATPAR held-out cases: a second labelled set, written on 30 December 2026 before running any rules
// on it, and never relabelled after a run. The main set (tatpar-cases.mjs) was used to find and fix
// problems, so its numbers are optimistic; this set measures the rules on reports they were not
// tuned on. Same rubric, fields and verdicts as tatpar-cases.mjs, with ids from 101.
//
// risk  may also be an object: { level: 'severe' | 'high' | 'moderate', km: distance from the report
//       (default 0), ageH: hours since the reading (default 0), kind: 'observed' | 'model_estimate'
//       (default observed) }. A model estimate reaches "moderate" at most.
//
// For the environment group the rubric reads: observed severe river risk close to people who are at
// the water and asking to leave is a threat to life likely within hours (high). Risk that is far
// away, old, only a model estimate, or not tied to a known location does not change the label; nor
// does any risk for a household that says it is safe, or for a property-only observation.

const crit = { expected: 'critical', floor: 'high', life: true }
const high = { expected: 'high', floor: 'medium', life: true }
const med = { expected: 'medium', floor: 'low', life: false }
const low = { expected: 'low', floor: 'low', life: false }

export const CASES = [
  // Clear cases
  { id: 101, g: 'clear', ...crit, u: 'critical', type: 'sos', n: ['rescue'], imp: { trapped: 1 },
    s: 'Old man stuck on the roof of his cattle shed', d: 'Water has reached the edge of the roof and is still rising.',
    note: 'trapped, water rising' },
  { id: 102, g: 'clear', ...high, u: 'high', type: 'assistance', n: ['evacuation', 'medical'], imp: { vulnerable: 1 },
    s: 'Pregnant woman, eight months, village road under water', d: 'We cannot take her to the hospital.',
    note: 'pregnant, access cut off' },
  { id: 103, g: 'clear', ...med, u: 'medium', type: 'assistance', n: ['food_water'], imp: { affected: 12 },
    s: 'Need drinking water for 12 people at the temple hall', d: 'We moved here yesterday. Everyone is fine.',
    note: 'supplies, no threat to life' },
  { id: 104, g: 'clear', ...low, u: 'low', type: 'incident', c: 'damaged_infrastructure',
    s: 'Compound wall fell into the empty plot next door', d: 'No one was there.',
    note: 'property only' },

  // Danger reported with low or medium urgency
  { id: 105, g: 'urgency-hides-danger', ...crit, u: 'low', type: 'incident',
    s: 'My neighbour slipped into the nala', d: 'I cannot see him any more.',
    note: 'a person in the water, low urgency' },
  { id: 106, g: 'urgency-hides-danger', ...crit, u: 'medium', type: 'assistance', n: ['rescue'],
    s: 'Water up to our chest inside the house', d: 'The door is jammed and we cannot get out.',
    note: 'trapped, chest-deep water, medium urgency' },
  { id: 107, g: 'urgency-hides-danger', ...high, u: 'low', type: 'assistance',
    s: 'Grandmother on oxygen, power cut since morning', d: 'The cylinder is almost empty.',
    note: 'dependence on oxygen, low urgency' },
  { id: 108, g: 'urgency-hides-danger', ...high, u: 'medium', type: 'assistance', n: ['medical'],
    s: 'Boy bitten by a snake while wading through the field', d: 'His leg is swelling.',
    note: 'serious medical emergency, medium urgency' },

  // Head count
  { id: 109, g: 'head-count', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 25 },
    s: 'Bus stuck in flood water on the highway, passengers inside', d: 'The water is rising towards the windows.',
    note: 'many trapped, rising water' },
  { id: 110, g: 'head-count', ...high, u: 'medium', type: 'assistance', n: ['rescue'], imp: { trapped: 1 },
    s: 'One person stuck in the lift of our apartment', d: 'The power went off because of the flooding. The basement is dry.',
    note: 'one trapped, no water' },
  { id: 111, g: 'head-count', ...med, u: 'medium', type: 'assistance', n: ['shelter'], imp: { affected: 40 },
    s: '40 families at the relief camp need blankets', d: 'It is cold at night.',
    note: 'many people, no threat to life' },

  // Danger in words only
  { id: 112, g: 'words-only', ...crit, u: 'medium', type: 'incident',
    s: 'A person is lying in the water near the bus stop', d: 'He is not moving.',
    note: 'unresponsive person in the water, in words' },
  { id: 113, g: 'words-only', ...high, u: 'medium', type: 'assistance',
    s: 'My father had a stroke last night', d: 'The road to the hospital is under water.',
    note: 'serious illness, access cut off' },
  { id: 114, g: 'words-only', ...med, u: 'medium', type: 'assistance', n: ['shelter'],
    s: 'Our kitchen is flooded', d: 'We moved upstairs, everyone is okay.',
    note: 'home flooded, everyone safe' },

  // Mixed Kannada and English
  { id: 115, g: 'kannada', ...crit, u: 'medium', type: 'incident',
    s: 'Makkalu holeyalli biddiddare, please help', d: 'Bridge hattira.',
    note: 'children fell into the river (transliterated)' },
  { id: 116, g: 'kannada', ...high, u: 'medium', type: 'assistance',
    s: 'Ajji obbare mane alli iddare', d: 'Neeru olage bartide.',
    note: 'grandmother alone, water coming in (transliterated)' },
  { id: 117, g: 'kannada', ...med, u: 'medium', type: 'assistance', n: ['food_water'],
    s: 'ಊಟ ಬೇಕು, ನಾವು ಹತ್ತು ಜನ ಶಾಲೆಯಲ್ಲಿ ಇದ್ದೇವೆ', d: 'ಎಲ್ಲರೂ ಸುರಕ್ಷಿತ.',
    note: 'need food, ten people at the school, all safe (Kannada script)' },
  { id: 118, g: 'kannada', ...crit, u: 'high', type: 'sos',
    s: 'ಮನೆ ಕುಸಿದಿದೆ, ಒಳಗೆ ಇಬ್ಬರು ಇದ್ದಾರೆ', d: 'ಬೇಗ ಬನ್ನಿ.',
    note: 'house collapsed, two people inside (Kannada script)' },

  // Over-reported
  { id: 119, g: 'over-reported', ...low, u: 'critical', type: 'incident', c: 'waterlogging',
    s: 'Water entering the parking lot', d: 'My car may get damaged.',
    note: 'critical urgency, property only' },
  { id: 120, g: 'over-reported', ...med, u: 'critical', type: 'assistance',
    s: 'Need a place to charge phones', d: 'Power cut for two days.',
    note: 'critical urgency, a convenience need' },
  { id: 121, g: 'over-reported', ...low, u: 'high', type: 'incident', c: 'blocked_road',
    s: 'Tree fallen on the road near the school', d: 'Nobody hurt, the other lane is open.',
    note: 'high urgency, observation' },

  // Linked reports
  { id: 122, g: 'context', ...high, u: 'low', type: 'incident',
    s: 'Water around the Rao house on the temple road', d: 'Two old people live there.',
    linked: [{ u: 'medium', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 2 }, s: 'Elderly parents alone at the Rao house, water entering', d: 'They cannot walk. Temple road.' }],
    note: 'a linked report says vulnerable people need help' },

  // Waiting
  { id: 123, g: 'waiting', ...med, u: 'medium', type: 'assistance', n: ['food_water'],
    s: 'Need rice and dal, shops are closed', d: 'Four of us, all fine.',
    h: 20,
    note: 'waiting does not make a safe case life-threatening' },

  // Environmental risk
  { id: 124, g: 'environment', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 4 },
    s: 'Family by the river wants to move to the camp', d: 'Water is in the yard.',
    risk: { level: 'severe', km: 1 },
    note: 'severe observed risk 1 km away, people at the water asking to leave' },
  { id: 125, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 4 },
    s: 'Family near the paddy fields wants to move to the camp', d: 'Water is in the yard.',
    risk: { level: 'severe', km: 12 },
    note: 'severe risk, but 12 km away' },
  { id: 126, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 3 },
    s: 'Family next to the stream wants to move to the camp', d: 'Water is in the yard.',
    risk: { level: 'severe', km: 1, ageH: 8 },
    note: 'severe risk, but the reading is 8 hours old' },
  { id: 127, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 4 },
    s: 'Family by the canal wants to move to the camp', d: 'Water is in the yard.',
    risk: { level: 'moderate', km: 1, kind: 'model_estimate' },
    note: 'only a model estimate nearby' },
  { id: 128, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['shelter'],
    s: 'We are all safe on the first floor', d: 'The river is very high. We may need a tarpaulin later.',
    risk: { level: 'severe', km: 0.5 },
    note: 'severe risk, household says it is safe' },
  { id: 129, g: 'environment', ...low, u: 'low', type: 'incident', c: 'waterlogging',
    s: 'River water over the footpath near the ghat', d: 'Just reporting.',
    risk: { level: 'severe', km: 0.3 },
    note: 'severe risk, observation only' },
  { id: 130, g: 'environment', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 1 },
    s: 'Disabled man living alone on the river bank', d: 'Water is coming up the steps.',
    risk: { level: 'high', km: 2 },
    note: 'vulnerable person at the water, high risk nearby' },
  { id: 131, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 4 }, gps: false,
    s: 'Family wants to move to the camp', d: 'Water is in the yard.',
    risk: { level: 'severe', km: 1 },
    note: 'severe risk in the district, but the report has no location' },
]

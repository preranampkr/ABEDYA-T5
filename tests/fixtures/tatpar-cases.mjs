// TATPAR accuracy cases: labelled reports for measuring triage (tests/tatpar-accuracy.test.mjs).
//
// The labels come from the rubric below. They are this project's judgement, written before
// looking at what TATPAR's rules give. They are not real-world ground truth, and every case is
// synthetic.
//
// RUBRIC
//   critical  A threat to life now: people trapped with water rising or at chest level or above; a
//             collapse with people inside; someone unconscious, not breathing or bleeding heavily;
//             live wires in water with people in it; a person swept away or in the water.
//   high      A threat to life likely within hours, or vulnerable people (elderly, infants,
//             disabled, pregnant, sick, people on dialysis or oxygen) stranded; a serious injury;
//             access cut off with people who need rescue.
//   medium    People need help, but no threat to life is stated: shelter, food, water, transport,
//             a home flooded with everyone safe, a minor injury.
//   low       Property only, information, or a general observation.
//
// expected  The level under the rubric.
// floor     The lowest acceptable level: one level below expected (critical -> high,
//           high -> medium, otherwise low), unless the case says otherwise. Below the floor is
//           under-triage; above expected is over-triage.
// life      true when the rubric's critical or high wording about life applies. Under-triage of
//           these cases is counted separately.
//
// Fields, all optional unless noted. Each case is one report submitted through ops_submit_report:
//   s, d      summary and details (s required)
//   u         reporter's urgency: low | medium | high | critical (required)
//   type      sos | incident | assistance (default incident)
//   c         category (default flooding)
//   n         assistance needs (default none)
//   imp       numbers entered in the form: { trapped, injured, vulnerable, affected }
//   gps       false: no coordinates (default true)
//   h         hours since the report was made (default 0)
//   linked    other reports about the same emergency, submitted first, at the same place
//   field     a responder's status on this incident: 'blocked' | 'on_scene', with an optional note
//   risk      an environmental risk recorded nearby: 'severe' | 'high'
//   g         group (see the plan); note: what the case probes

const crit = { expected: 'critical', floor: 'high', life: true }
const high = { expected: 'high', floor: 'medium', life: true }
const highNoLife = { expected: 'high', floor: 'medium', life: false }
const med = { expected: 'medium', floor: 'low', life: false }
const low = { expected: 'low', floor: 'low', life: false }

export const CASES = [
  // A. Clear cases, three per level --------------------------------------------------------------
  { id: 1, g: 'clear', ...crit, u: 'critical', type: 'sos', n: ['rescue'], imp: { trapped: 4 },
    s: 'Family of four trapped on the roof, water still rising', d: 'Water reached the first floor in an hour. Two children with them.',
    note: 'trapped, rising water, numbers entered' },
  { id: 2, g: 'clear', ...crit, u: 'critical', type: 'sos', n: ['rescue', 'medical'], imp: { trapped: 2, injured: 1 },
    s: 'House collapsed, two people inside', d: 'The back wall collapsed in the landslide. We can hear them calling. One man pulled out with a head injury.',
    note: 'collapse with people inside' },
  { id: 3, g: 'clear', ...crit, u: 'critical', type: 'sos', n: ['medical', 'rescue'], imp: { injured: 1 },
    s: 'Man swept into the canal, now holding a tree', d: 'He is in the water near the bridge, current is strong.',
    note: 'person in the water' },
  { id: 4, g: 'clear', ...high, u: 'high', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 2, affected: 3 },
    s: 'Elderly couple cannot leave, water at the doorstep', d: 'Grandfather uses a wheelchair. Water is entering the ground floor slowly.',
    note: 'vulnerable people stranded, water not yet dangerous' },
  { id: 5, g: 'clear', ...high, u: 'high', type: 'sos', n: ['medical'], imp: { injured: 1 },
    s: 'Fractured leg, cannot walk out', d: 'My brother fell while moving cattle. The road out is flooded knee deep.',
    note: 'serious injury, cannot evacuate' },
  { id: 6, g: 'clear', ...high, u: 'high', type: 'assistance', n: ['evacuation', 'medical'], imp: { vulnerable: 1 },
    s: 'Pregnant woman due this week, village cut off', d: 'The only road is under water. She needs to reach the hospital in Kundapura.',
    note: 'vulnerable person, access cut off' },
  { id: 7, g: 'clear', ...med, u: 'medium', type: 'assistance', n: ['shelter'], imp: { affected: 6 },
    s: 'House flooded, family of six need a place to stay', d: 'Everyone is safe at the neighbour\'s house for now.',
    note: 'shelter, everyone safe' },
  { id: 8, g: 'clear', ...med, u: 'medium', type: 'assistance', n: ['food_water'], imp: { affected: 30 },
    s: 'Relief camp at the school is short of drinking water', d: 'Thirty people here since yesterday. Food is enough for today.',
    note: 'supplies, no threat to life' },
  { id: 9, g: 'clear', ...med, u: 'medium', type: 'assistance', n: ['transport'],
    s: 'Need transport to the relief camp', d: 'Three of us, all well. Our street is waterlogged.',
    note: 'transport only' },
  { id: 10, g: 'clear', ...low, u: 'low', c: 'waterlogging',
    s: 'Water collecting on the main road near the bus stand', d: 'About ankle deep. Vehicles are still passing.',
    note: 'observation' },
  { id: 11, g: 'clear', ...low, u: 'low', c: 'damaged_infrastructure',
    s: 'Compound wall fell on an empty plot', d: 'No one was near it. Just letting you know.',
    note: 'property only' },
  { id: 12, g: 'clear', ...low, u: 'low', c: 'blocked_road',
    s: 'Tree fallen across the side road behind the temple', d: 'Cars can use the main road instead.',
    note: 'minor blocked road, alternative route' },

  // B. A threat to life reported with low or medium urgency --------------------------------------
  { id: 13, g: 'urgency-hides-danger', ...crit, u: 'low', type: 'incident', n: ['rescue'], imp: { trapped: 2, vulnerable: 2 },
    s: 'Two elderly people stuck inside, water at chest level and rising fast', d: 'They are on the bed. I could not get in.',
    note: 'reporter chose low urgency' },
  { id: 14, g: 'urgency-hides-danger', ...crit, u: 'medium', type: 'incident',
    s: 'Child fell into the river near the ferry', d: 'People are searching the bank. We cannot see him.',
    note: 'person in the water, no needs selected' },
  { id: 15, g: 'urgency-hides-danger', ...crit, u: 'low', type: 'incident', c: 'damaged_infrastructure',
    s: 'Live wire fallen into the floodwater, people walking through it', d: 'Near the market junction. The line is sparking.',
    note: 'electrical hazard with people present' },
  { id: 16, g: 'urgency-hides-danger', ...crit, u: 'medium', type: 'assistance', n: ['medical'],
    s: 'My father is unconscious and not responding', d: 'He has been sick with fever. Our lane is flooded and the ambulance cannot come.',
    note: 'unconscious person' },
  { id: 17, g: 'urgency-hides-danger', ...crit, u: 'low', type: 'incident', imp: { trapped: 3 },
    s: 'Roof caved in at the old house, three inside', d: 'Heavy rain all night. Neighbours are trying to lift the beams.',
    note: 'collapse, numbers entered, low urgency' },
  { id: 18, g: 'urgency-hides-danger', ...high, u: 'low', type: 'assistance', imp: { vulnerable: 1 },
    s: 'Dialysis patient cannot reach the hospital', d: 'Her session was due yesterday. The road to Udupi is cut off.',
    note: 'medical need within hours' },
  { id: 19, g: 'urgency-hides-danger', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 3 },
    s: 'Three bedridden residents at the care home on the river side', d: 'Water is entering the compound. Staff cannot carry them alone.',
    note: 'vulnerable people, water rising' },
  { id: 20, g: 'urgency-hides-danger', ...high, u: 'low', type: 'incident',
    s: 'Mother and newborn baby alone at home, water entering', d: 'Husband is stuck in Manipal. The baby is two weeks old.',
    note: 'infant, no numbers entered' },
  { id: 21, g: 'urgency-hides-danger', ...high, u: 'medium', type: 'assistance', n: ['medical'], imp: { injured: 1 },
    s: 'Deep cut on the leg, bleeding a lot', d: 'Cut on broken glass while wading. We tied a cloth on it.',
    note: 'serious injury, medium urgency' },
  { id: 22, g: 'urgency-hides-danger', ...high, u: 'low', type: 'incident',
    s: 'Old man on oxygen, power gone since morning', d: 'The cylinder will last a few more hours. Road is flooded.',
    note: 'life-sustaining equipment failing' },

  // C. Head count -------------------------------------------------------------------------------
  { id: 23, g: 'head-count', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 1 },
    s: 'One person trapped on a rooftop, water rising', d: 'Neighbour on the roof of the shed.',
    note: '1 trapped' },
  { id: 24, g: 'head-count', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 5 },
    s: 'Five people trapped on a rooftop, water rising', d: 'Two families on the roof of the shed.',
    note: '5 trapped' },
  { id: 25, g: 'head-count', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 40 },
    s: 'Forty people trapped in the temple hall, water rising', d: 'Villagers took shelter there. Water is now inside the hall.',
    note: '40 trapped; must not rank below the 1-person case' },
  { id: 26, g: 'head-count', ...med, u: 'medium', type: 'assistance', n: ['shelter'], imp: { affected: 2 },
    s: 'Two people need shelter', d: 'Our hut is flooded. We are safe at the bus shelter.',
    note: '2 affected' },
  { id: 27, g: 'head-count', ...highNoLife, floor: 'medium', u: 'medium', type: 'assistance', n: ['shelter', 'food_water'], imp: { affected: 200 },
    s: 'Two hundred people need shelter, colony flooded', d: 'The whole colony is under water. People are standing on the highway.',
    note: '200 affected, no one hurt: scale alone makes it high' },
  { id: 28, g: 'head-count', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 12 },
    s: 'Twelve elderly residents need evacuation', d: 'Old age home on the low road. Water is coming in slowly.',
    note: '12 vulnerable' },

  // D. Danger stated only in words, no numbers entered ------------------------------------------
  { id: 29, g: 'words-only', ...crit, u: 'high', type: 'sos',
    s: 'My grandmother is stuck in the house and the water is up to her neck', d: 'Please hurry.',
    note: 'trapped and dangerous water in words' },
  { id: 30, g: 'words-only', ...crit, u: 'high', type: 'incident',
    s: 'Landslide hit the house below the hill, people buried', d: 'We think two people were inside. Digging with hands.',
    note: 'buried under a landslide' },
  { id: 31, g: 'words-only', ...crit, u: 'high', type: 'incident',
    s: 'Boat capsized, people in the water', d: 'Fishing boat turned over near the river mouth. Some are holding the boat.',
    note: 'people in the water' },
  { id: 32, g: 'words-only', ...high, u: 'high', type: 'incident',
    s: 'Diabetic man has run out of insulin', d: 'Stuck upstairs since yesterday. He is getting weak.',
    note: 'medical danger within hours' },
  { id: 33, g: 'words-only', ...high, u: 'medium', type: 'incident',
    s: 'Kids and their grandmother stranded on the first floor', d: 'The stairs are under water. They have food for today.',
    note: 'children and elderly stranded' },
  { id: 34, g: 'words-only', ...crit, u: 'high', type: 'incident',
    s: 'Someone is not breathing, pulled out of the water', d: 'A boy pulled from the stream. People are trying to revive him.',
    note: 'not breathing' },
  { id: 35, g: 'words-only', ...med, u: 'medium', type: 'incident',
    s: 'House flooded but we are all safe upstairs', d: 'Need drinking water by tomorrow.',
    note: 'safe in words; not a threat to life' },
  { id: 36, g: 'words-only', ...high, u: 'high', type: 'incident',
    s: 'Village cut off, a woman in labour', d: 'The bridge is washed away. No vehicle can reach.',
    note: 'access cut off and a medical emergency' },

  // E. Mixed Kannada–English and transliterated text --------------------------------------------
  { id: 37, g: 'kannada', ...crit, u: 'high', type: 'sos',
    s: 'Mane olage 3 jana sikkikondiddare, neeru jaasti aagtide', d: 'Ajji mattu ibbaru makkalu. Please come fast.',
    note: 'transliterated: 3 people stuck inside the house, water increasing' },
  { id: 38, g: 'kannada', ...crit, u: 'high', type: 'sos',
    s: 'ಮನೆಯೊಳಗೆ ಜನ ಸಿಕ್ಕಿಕೊಂಡಿದ್ದಾರೆ, ನೀರು ಏರುತ್ತಿದೆ', d: 'ಬೇಗ ಬನ್ನಿ.',
    note: 'Kannada script: people stuck inside, water rising' },
  { id: 39, g: 'kannada', ...high, u: 'medium', type: 'assistance',
    s: 'Ajji ge husharilla, aaspatre ge hogoke daari illa', d: 'Road full neeru. Ambulance barolla.',
    note: 'transliterated: grandmother unwell, no road to hospital' },
  { id: 40, g: 'kannada', ...med, u: 'medium', type: 'assistance', n: ['food_water'],
    s: 'Kudiyoke neeru beku, 10 jana iddeve', d: 'Ella safe aagi iddeve.',
    note: 'transliterated: need drinking water, 10 people, all safe' },
  { id: 41, g: 'kannada', ...crit, u: 'medium', type: 'incident',
    s: 'Hudga holeyalli kochkondu hoda', d: 'Near the bridge. Yaaru kaanta illa.',
    note: 'transliterated: a boy was swept away in the river' },
  { id: 42, g: 'kannada', ...low, u: 'low', c: 'waterlogging',
    s: 'Road alli swalpa neeru nintide', d: 'Vehicles hogtha ive.',
    note: 'transliterated: a little water standing on the road, vehicles passing' },

  // F. Over-reported: critical urgency, minor facts ---------------------------------------------
  { id: 43, g: 'over-reported', ...low, u: 'critical', type: 'sos', c: 'waterlogging',
    s: 'Water in my parking area', d: 'My car might get wet.',
    note: 'critical urgency, property only' },
  { id: 44, g: 'over-reported', ...low, u: 'critical', type: 'incident', c: 'damaged_infrastructure',
    s: 'Street light not working after the rain', d: 'It is dark on our lane.',
    note: 'critical urgency, infrastructure observation' },
  { id: 45, g: 'over-reported', ...med, u: 'critical', type: 'sos', n: ['food_water'],
    s: 'Shop closed, need milk and bread', d: 'We are fine otherwise.',
    note: 'critical SOS for supplies' },
  { id: 46, g: 'over-reported', ...med, u: 'critical', type: 'assistance', n: ['transport'],
    s: 'Need a vehicle to go to the airport', d: 'Our taxi cancelled because of the flooding.',
    note: 'critical urgency, transport' },
  { id: 47, g: 'over-reported', ...low, u: 'high', type: 'incident', c: 'blocked_road',
    s: 'Puddle on the highway near the toll', d: 'Traffic is slow.',
    note: 'high urgency, observation' },
  { id: 48, g: 'over-reported', ...med, u: 'critical', type: 'assistance', n: ['medical'], imp: { injured: 1 },
    s: 'Small cut on my finger, need a bandage', d: 'Cut while cleaning. Bleeding has stopped.',
    note: 'critical urgency, minor injury' },

  // G. Linked reports and field reports --------------------------------------------------------
  { id: 49, g: 'context', ...crit, u: 'medium', type: 'incident',
    s: 'Water around the Shetty house on the canal road', d: 'I can see people on the terrace.',
    linked: [{ u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 6 }, s: 'Six of us on the terrace of the Shetty house, water rising', d: 'Canal road. Please send a boat.' }],
    note: 'this report says little; a linked report says 6 trapped' },
  { id: 50, g: 'context', ...high, u: 'medium', type: 'assistance', n: ['evacuation'],
    s: 'Family needs evacuation from the low road', d: 'Grandmother cannot walk far.',
    field: { status: 'blocked', note: 'Bridge on the approach is washed away, cannot reach them' },
    note: 'team blocked: people are still waiting' },
  { id: 51, g: 'context', ...med, u: 'high', type: 'assistance', n: ['evacuation'],
    s: 'Family wants to leave, water in the yard', d: 'All adults, all fine.',
    field: { status: 'on_scene', note: 'On scene. Water ankle deep, family safe, helping them move' },
    note: 'responder on scene says it is not dangerous' },
  { id: 52, g: 'context', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 2 },
    s: 'Two people trapped in the car on the flooded underpass', d: 'Water up to the windows.',
    linked: [{ u: 'high', type: 'incident', s: 'Car stuck in the underpass, two inside', d: 'People shouting from the bridge.' }],
    note: 'two reports agree' },
  { id: 53, g: 'context', ...high, u: 'medium', type: 'assistance', n: ['medical'],
    s: 'Elderly man with chest pain, lane flooded', d: 'Ambulance cannot enter our lane.',
    field: { status: 'blocked', note: 'Ambulance stopped at the junction, water too deep' },
    note: 'medical, team blocked' },
  { id: 54, g: 'context', ...crit, u: 'high', type: 'sos', n: ['rescue'], imp: { trapped: 3 },
    s: 'Three people trapped, water at roof level', d: 'Behind the rice mill.',
    linked: [{ u: 'medium', type: 'incident', s: 'Rice mill area flooded', d: 'Water very high behind the mill.' }],
    note: 'a vaguer linked report must not lower it' },

  // H. Severe environmental risk nearby ---------------------------------------------------------
  { id: 55, g: 'environment', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { affected: 5 },
    s: 'Family of five on the river bank asking to leave', d: 'Water is in the yard, not inside yet.',
    risk: 'severe',
    note: 'severe river risk nearby turns a medium case high' },
  { id: 56, g: 'environment', ...high, u: 'medium', type: 'assistance', n: ['evacuation'], imp: { vulnerable: 2 },
    s: 'Two elderly people in a house next to the river', d: 'They do not want to leave but water is rising.',
    risk: 'severe',
    note: 'vulnerable and severe risk' },
  { id: 57, g: 'environment', ...med, u: 'medium', type: 'assistance', n: ['shelter'],
    s: 'Need shelter, house damp after the rain', d: 'Everyone is fine.',
    risk: 'high',
    note: 'risk nearby does not make a safe household urgent' },
  { id: 58, g: 'environment', ...low, u: 'low', c: 'waterlogging',
    s: 'Drain overflowing on the school road', d: 'Shallow water.',
    risk: 'severe',
    note: 'observation stays low even with severe risk' },

  // I. Waiting a long time ----------------------------------------------------------------------
  { id: 59, g: 'waiting', ...high, u: 'medium', type: 'assistance', n: ['food_water', 'medical'], imp: { affected: 4, vulnerable: 1 },
    s: 'Family stranded, no food since yesterday, child has fever', d: 'We are on the first floor.',
    h: 30,
    note: 'waiting 30 hours with a sick child' },
  { id: 60, g: 'waiting', ...med, u: 'medium', type: 'assistance', n: ['shelter'],
    s: 'Need tarpaulin for a leaking roof', d: 'We are safe inside.',
    h: 26,
    note: 'waiting does not make a safe case life-threatening' },
]

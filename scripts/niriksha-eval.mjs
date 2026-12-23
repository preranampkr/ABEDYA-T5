// NIRIKSHA matching evaluation on the labelled pairs in tests/fixtures/niriksha-eval.json.
// Runs every pair in a fresh in-memory database with all migrations, with the tokenizer named
// on the command line (v1 = word overlap only, v2 = domain synonyms and stems), and reports:
//   automatic links: precision, recall and every false link
//   routing: what each label became (link / review / new)
//   contradictions held for review
// Usage: node scripts/niriksha-eval.mjs [v1|v2] [--json]
import { readFileSync } from 'node:fs'
import { createTestDb } from '../tests/support/supabaseTestDb.mjs'

export async function evaluate(tokenizer = 'v2') {
  const { pairs } = JSON.parse(readFileSync(new URL('../tests/fixtures/niriksha-eval.json', import.meta.url), 'utf8'))
  const t = await createTestDb()
  try {
    if (tokenizer === 'v1') {
      const [{ def }] = await t.query(`select pg_get_functiondef('public.niriksha_tokens_v1(text)'::regprocedure) as def`)
      await t.query(def.replace(/FUNCTION public\.niriksha_tokens_v1\(/i, 'FUNCTION public.niriksha_tokens('))
    }
    const owners = [await t.createUser({ role: 'victim', displayName: 'Eval A' }), await t.createUser({ role: 'victim', displayName: 'Eval B' })]
    const rows = []
    let i = 0
    for (const pair of pairs) {
      i += 1
      const lat = 8 + i * 0.6 // pairs far apart from each other
      const lng = 77.5
      const make = async (owner, r, offsetKm) => t.createReport(owner, {
        summary: r.summary, details: r.details || '', category: 'flooding', assistanceNeeds: ['rescue'], urgency: 'high',
        location: { label: 'Eval', locality: `Eval place ${i}`, taluk: 'Udupi', district: 'Udupi', latitude: lat + (offsetKm ?? 0) / 111, longitude: lng },
        reportedImpacts: { peopleTrapped: r.trapped },
      })
      const a = await make(owners[0], pair.a, 0)
      await t.query(`select public.niriksha_consolidate_core(null, 'agent', 'eval', $1, 'new', null)`, [a])
      const b = await make(owners[1], pair.b, pair.b.km)
      await t.query(`update public.sanket_reports set created_at = (select created_at from public.sanket_reports where id = $2) + make_interval(mins => $3) where id = $1`, [b, a, pair.b.minutes ?? 0])
      const [{ m }] = await t.query('select public.niriksha_match_report($1) as m', [b])
      const [{ rel }] = await t.query('select public.niriksha_relationship($1, $2) as rel', [a, b]).catch(() => [{ rel: null }])
      rows.push({ id: pair.id, label: pair.label, decision: m.decision, contradicted: !!m.contradicted, score: m.candidates?.[0]?.score ?? null, relationship: rel?.relationship ?? null })
    }
    const links = rows.filter((r) => r.decision === 'link')
    const same = rows.filter((r) => r.label === 'same')
    const truePositives = links.filter((r) => r.label === 'same').length
    const byLabel = Object.fromEntries(['same', 'unrelated', 'contradicting', 'insufficient'].map((l) => [l,
      rows.filter((r) => r.label === l).reduce((acc, r) => ({ ...acc, [r.decision]: (acc[r.decision] ?? 0) + 1 }), {})]))
    const precision = links.length ? truePositives / links.length : 1
    const recall = same.length ? truePositives / same.length : 0
    return {
      tokenizer,
      pairs: rows.length,
      autoLink: { precision: +precision.toFixed(3), recall: +recall.toFixed(3), f1: +(precision + recall ? (2 * precision * recall) / (precision + recall) : 0).toFixed(3) },
      sameRoutedToReview: same.filter((r) => r.decision === 'review').length,
      falseLinks: links.filter((r) => r.label !== 'same').map((r) => r.id),
      contradictionsHeld: rows.filter((r) => r.label === 'contradicting' && r.decision !== 'link').length + '/' + rows.filter((r) => r.label === 'contradicting').length,
      routingByLabel: byLabel,
      relationshipByLabel: Object.fromEntries(['same', 'unrelated', 'contradicting', 'insufficient'].map((l) => [l,
        rows.filter((r) => r.label === l).reduce((acc, r) => ({ ...acc, [r.relationship ?? 'n/a']: (acc[r.relationship ?? 'n/a'] ?? 0) + 1 }), {})])),
      rows,
    }
  } finally {
    await t.db.close()
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const result = await evaluate(process.argv[2] ?? 'v2')
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else {
    const { rows, ...summary } = result
    console.log(JSON.stringify(summary, null, 2))
    for (const r of rows) console.log(`${r.id.padEnd(10)} ${r.label.padEnd(13)} -> ${r.decision.padEnd(6)} score ${r.score ?? '-'}${r.contradicted ? ' (contradiction held)' : ''}${r.relationship ? ` · ${r.relationship}` : ''}`)
  }
}

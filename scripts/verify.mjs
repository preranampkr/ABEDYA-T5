// One command reproduces the whole check: types (app and worker), lint, build and every test.
// Usage: npm run verify. Local only: no network, no staging, no secrets. Exits non-zero on any failure.
import { spawn } from 'node:child_process'

const steps = [
  ['Types (app)', 'npx', ['tsc', '-b']],
  ['Types (worker, API, packages)', 'npx', ['tsc', '-p', 'tsconfig.node.json', '--noEmit']],
  ['Lint', 'npx', ['oxlint']],
  ['Build', 'npx', ['vite', 'build']],
  ['Tests', 'node', ['--test', '--test-concurrency=6', '--test-reporter=spec', 'tests/*.test.mjs']],
]

const run = (cmd, args) => new Promise((resolve) => {
  const started = Date.now()
  let out = ''
  const child = spawn([cmd, ...args].map((a) => (a.includes('*') ? `"${a}"` : a)).join(' '), { shell: true, env: { ...process.env, ABHEDYA_ENABLE_RACE_CHECK: '' } })
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  child.on('close', (code) => resolve({ code, out, ms: Date.now() - started }))
})

const results = []
for (const [name, cmd, args] of steps) {
  process.stdout.write(`${name} … `)
  const r = await run(cmd, args)
  let detail = ''
  if (name === 'Tests') {
    const n = (k) => Number(r.out.match(new RegExp(`ℹ ${k} (\\d+)`))?.[1] ?? 0)
    detail = `${n('pass')}/${n('tests')} passed`
    const failed = [...r.out.matchAll(/^✖ (.+?) \(\d/gm)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i && v !== 'failing tests:')
    if (failed.length) detail += `; failed: ${failed.join('; ')}`
  }
  console.log(`${r.code === 0 ? 'ok' : 'FAILED'} (${(r.ms / 1000).toFixed(1)} s)${detail ? ` ${detail}` : ''}`)
  if (r.code !== 0 && name !== 'Tests') console.log(r.out.split('\n').filter((l) => /error|warn/i.test(l)).slice(0, 15).join('\n'))
  results.push({ name, ok: r.code === 0 })
}
const failed = results.filter((r) => !r.ok)
console.log(failed.length ? `\nVERIFY FAILED: ${failed.map((f) => f.name).join(', ')}` : '\nVERIFY PASSED: types, lint, build and every test')
process.exit(failed.length ? 1 : 0)

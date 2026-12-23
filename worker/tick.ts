// One bounded run of the worker, for a serverless host: process the queue until it is idle or the
// time budget is spent, optionally refresh the environmental feeds. Leases make overlapping runs safe:
// a task is held by one runner at a time, and an unfinished one returns to the queue when its lease ends.
import { runEnvironmentFeeds } from './feeds/environment.ts'
import { runCycle, type TaskTrace } from './runtime.ts'
import type { Composer } from './composer.ts'
import type { AgentDb } from './db.ts'

export interface TickOptions {
  db: AgentDb
  composer: Composer
  worker: string
  /** Stop starting new cycles after this many milliseconds (default 40 s). */
  budgetMs?: number
  feeds?: boolean
  fetch?: typeof fetch
  now?: () => number
  trace?: (record: TaskTrace) => void
}

export interface TickResult {
  cycles: number
  claimed: number
  succeeded: number
  failed: number
  idle: boolean
  feeds: { recorded: number; duplicates: number; failed: string[] } | { error: string } | null
  /** Quiet areas newly detected this tick (each becomes an event for NIRIKSHA), or the error. */
  quietAreas: { checked: number; detected: number } | { error: string } | null
  ms: number
}

export async function tick(options: TickOptions): Promise<TickResult> {
  const now = options.now ?? Date.now
  const started = now()
  const budget = options.budgetMs ?? 40_000
  const result: TickResult = { cycles: 0, claimed: 0, succeeded: 0, failed: 0, idle: false, feeds: null, quietAreas: null, ms: 0 }
  if (options.feeds) {
    // A failing feed never stops the agents.
    try {
      const f = await runEnvironmentFeeds(options.db, options.fetch ?? fetch)
      result.feeds = { recorded: f.recorded, duplicates: f.duplicates, failed: f.failed }
    } catch (error) {
      result.feeds = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  // Quiet areas: one cheap read per tick; a failure never stops the agents.
  try {
    const scan = await options.db.rpc<{ checked: number; detected: number }>('niriksha_scan_quiet_areas', { p_quiet_minutes: null })
    result.quietAreas = { checked: scan?.checked ?? 0, detected: scan?.detected ?? 0 }
  } catch (error) {
    result.quietAreas = { error: error instanceof Error ? error.message : String(error) }
  }
  while (now() - started < budget) {
    const cycle = await runCycle({ db: options.db, composer: options.composer, worker: options.worker, trace: options.trace, leaseSeconds: 60 })
    result.cycles++
    result.claimed += cycle.claimed
    result.succeeded += cycle.succeeded
    result.failed += cycle.failed
    if (cycle.claimed === 0) {
      result.idle = true
      break
    }
  }
  result.ms = now() - started
  return result
}

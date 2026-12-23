import { AGENT_NAMES, validateProposal, type AgentName, type ClaimedTask, type ProposalResult } from '../packages/contracts/index.ts'
import type { Composer } from './composer.ts'
import type { AgentDb } from './db.ts'
import { niriksha } from './agents/niriksha.ts'
import { raksha } from './agents/raksha.ts'
import { sandesh } from './agents/sandesh.ts'
import { tatpar } from './agents/tatpar.ts'
import type { Agent } from './agents/types.ts'

export const AGENTS: Record<AgentName, Agent> = { NIRIKSHA: niriksha, TATPAR: tatpar, RAKSHA: raksha, SANDESH: sandesh }

/** Execution failures worth retrying: the agent re-plans on the next attempt (for example, another unit). */
const RETRYABLE_EXECUTION_CODES = new Set(['unit_unavailable', 'execution_error', 'stale_consolidation'])

class TaskError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable: boolean) {
    super(message)
    this.retryable = retryable
  }
}

export interface RuntimeOptions {
  db: AgentDb
  composer: Composer
  worker: string
  agents?: AgentName[]
  batchSize?: number
  leaseSeconds?: number
  log?: (line: string) => void
  /** One structured record per task (JSON-serialisable), for execution logs and replay. */
  trace?: (record: TaskTrace) => void
}

/** What happened to one task: its event, every proposal and how the database judged it, and the outcome. */
export interface TaskTrace {
  at: string
  worker: string
  taskId: number
  agent: AgentName
  attempt: number
  maxAttempts: number
  correlationId: string
  event: { id: number | string; type: string; aggregateId: string; simulationRunId: string | null }
  proposals: Array<{ actionType: string; targetId: string; actionId?: string; status?: string; mode?: string; duplicate?: boolean; error?: string | null }>
  outcome: 'succeeded' | 'failed'
  retry?: string
  error?: string
  retryable?: boolean
  ms: number
}

export interface CycleResult {
  claimed: number
  succeeded: number
  failed: number
}

async function runTask(task: ClaimedTask, options: RuntimeOptions, traced: TaskTrace['proposals']) {
  const agent = AGENTS[task.agent]
  const proposals = await agent.handle(task, { db: options.db, composer: options.composer })
  const outcomes: Array<Pick<ProposalResult, 'actionId' | 'status' | 'mode' | 'duplicate'> & { actionType: string }> = []
  for (const proposal of proposals) {
    const problems = validateProposal(task.agent, proposal)
    if (problems.length > 0) {
      traced.push({ actionType: proposal.actionType, targetId: proposal.targetId, status: 'invalid', error: problems.join('; ') })
      throw new TaskError(`Invalid ${proposal.actionType} proposal: ${problems.join('; ')}`, false)
    }
    const result = await options.db.rpc<ProposalResult>('agent_propose_action', {
      p_task_id: task.taskId,
      p_agent: task.agent,
      p_action_type: proposal.actionType,
      p_target_id: proposal.targetId,
      p_args: proposal.args,
      p_rationale: proposal.rationale,
      p_idempotency_key: proposal.idempotencyKey,
    })
    traced.push({ actionType: proposal.actionType, targetId: proposal.targetId, actionId: result.actionId, status: result.ok ? result.status : `rejected:${result.code}`,
      mode: result.mode, duplicate: result.duplicate, error: result.error ? `${result.error.code ?? ''} ${result.error.message ?? ''}`.trim() : null })
    if (!result.ok) throw new TaskError(`${proposal.actionType} rejected: ${result.code} ${result.message ?? ''}`.trim(), false)
    options.log?.(
      `${task.agent} ${proposal.actionType} ${proposal.targetId} -> ${result.status} (${result.mode})${result.duplicate ? ' [duplicate]' : ''}`,
    )
    if (result.status === 'failed') {
      const code = result.error?.code ?? 'unknown'
      throw new TaskError(`${proposal.actionType} failed: ${code} ${result.error?.message ?? ''}`.trim(), RETRYABLE_EXECUTION_CODES.has(code))
    }
    outcomes.push({ actionType: proposal.actionType, actionId: result.actionId, status: result.status, mode: result.mode, duplicate: result.duplicate })
  }
  return { actions: outcomes }
}

/** Claims one batch of tasks and runs each through its agent. */
export async function runCycle(options: RuntimeOptions): Promise<CycleResult> {
  const agents = options.agents ?? [...AGENT_NAMES]
  await options.db.rpc('agent_heartbeat', { p_worker: options.worker, p_agents: agents })
  const tasks = await options.db.rpc<ClaimedTask[]>('agent_claim_tasks', {
    p_worker: options.worker,
    p_agents: agents,
    p_limit: options.batchSize ?? 20,
    p_lease_seconds: options.leaseSeconds ?? 60,
  })
  const result: CycleResult = { claimed: tasks.length, succeeded: 0, failed: 0 }
  for (const task of tasks) {
    const started = Date.now()
    const traced: TaskTrace['proposals'] = []
    const trace = (extra: Pick<TaskTrace, 'outcome'> & Partial<TaskTrace>) => {
      try {
        options.trace?.({
          at: new Date(started).toISOString(), worker: options.worker, taskId: task.taskId, agent: task.agent, attempt: task.attempt,
          maxAttempts: task.maxAttempts, correlationId: task.correlationId,
          event: { id: task.event.id, type: task.event.type, aggregateId: task.event.aggregateId, simulationRunId: task.event.simulationRunId ?? null },
          proposals: traced, ms: Date.now() - started, ...extra,
        })
      } catch { /* logging must never break a task */ }
    }
    try {
      const output = await runTask(task, options, traced)
      await options.db.rpc('agent_complete_task', { p_task_id: task.taskId, p_worker: options.worker, p_output: output })
      result.succeeded++
      trace({ outcome: 'succeeded' })
    } catch (error) {
      const retryable = error instanceof TaskError ? error.retryable : true
      const message = error instanceof Error ? error.message : String(error)
      const next = await options.db.rpc<string>('agent_fail_task', {
        p_task_id: task.taskId,
        p_worker: options.worker,
        p_error: message,
        p_retryable: retryable,
      })
      options.log?.(`${task.agent} task ${task.taskId} failed (${next}): ${message}`)
      result.failed++
      trace({ outcome: 'failed', retry: next, error: message, retryable })
    }
  }
  return result
}

/** Runs cycles until no task is ready, for tests and scenarios. */
export async function runUntilIdle(options: RuntimeOptions, maxCycles = 50): Promise<CycleResult> {
  const total: CycleResult = { claimed: 0, succeeded: 0, failed: 0 }
  for (let i = 0; i < maxCycles; i++) {
    const cycle = await runCycle(options)
    total.claimed += cycle.claimed
    total.succeeded += cycle.succeeded
    total.failed += cycle.failed
    if (cycle.claimed === 0) break
  }
  return total
}

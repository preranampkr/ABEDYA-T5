import { createClient } from '@supabase/supabase-js'

/**
 * The worker's only path to the database: named RPCs. Writes go through
 * agent_propose_action and the task RPCs; reads go through the agent_*_context
 * RPCs, which return no reporter contact details.
 */
export interface AgentDb {
  rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T>
}

export class AgentDbError extends Error {
  readonly code: string | undefined
  constructor(fn: string, message: string, code?: string) {
    super(`${fn}: ${message}`)
    this.name = 'AgentDbError'
    this.code = code
  }
}

/** Supabase-backed AgentDb using the service role key (server-side only, never in the browser). */
export function createSupabaseAgentDb(url: string, serviceRoleKey: string): AgentDb {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  return {
    async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const { data, error } = await client.rpc(name, args)
      if (error) throw new AgentDbError(name, error.message, error.code)
      return data as T
    },
  }
}

import { CircleAlert, CircleCheck, CirclePause } from 'lucide-react'
import { AGENT_IDENTITY } from './identity'

export type GlyphState = 'healthy' | 'degraded' | 'held'

const STATE: Record<GlyphState, { icon: typeof CircleCheck; text: string }> = {
  healthy: { icon: CircleCheck, text: 'Running' },
  degraded: { icon: CircleAlert, text: 'Degraded' },
  held: { icon: CirclePause, text: 'Held for a person' },
}

/**
 * An agent's vector glyph with its state as an icon and a word, never colour
 * alone. 'held' means proposals wait for a person; 'degraded' means no recent
 * heartbeat or failed work.
 */
export default function AgentGlyph({ agent, state, detail, compact = false }: {
  agent: string
  state: GlyphState
  /** Extra plain-language context, e.g. "2 decisions waiting". */
  detail?: string
  compact?: boolean
}) {
  const identity = AGENT_IDENTITY[agent] ?? AGENT_IDENTITY.ORCHESTRATOR
  const Icon = identity.icon
  const { icon: StateIcon, text } = STATE[state]
  return (
    <span className={`agent-glyph is-${state} ${compact ? 'is-compact' : ''}`} data-agent={agent}
      role="img" aria-label={`${agent}, ${identity.role}: ${text}${detail ? `, ${detail}` : ''}`}>
      <span className="agent-glyph-mark" aria-hidden="true">
        <Icon size={18} strokeWidth={1.75} />
        <StateIcon className="agent-glyph-state" size={12} strokeWidth={2.25} />
      </span>
      {!compact && (
        <span className="agent-glyph-text" aria-hidden="true">
          <strong>{agent}</strong>
          <span>{text}{detail ? ` · ${detail}` : ''}</span>
        </span>
      )}
    </span>
  )
}

import { Bot, Brain, Eye, Radio, Users, type LucideIcon } from 'lucide-react'

/** One visual identity per agent, used by the sidebar, the chamber and the agent pages. */
export const AGENT_IDENTITY: Record<string, { icon: LucideIcon; role: string; page: string }> = {
  NIRIKSHA: { icon: Eye, role: 'Observes and consolidates reports', page: '/ops/niriksha' },
  TATPAR: { icon: Brain, role: 'Assesses and prioritises', page: '/ops/tatpar' },
  RAKSHA: { icon: Users, role: 'Plans and tracks dispatch', page: '/ops/raksha' },
  SANDESH: { icon: Radio, role: 'Composes messages', page: '/ops/sandesh' },
  ORCHESTRATOR: { icon: Bot, role: 'Routes work and holds approvals', page: '/ops/orchestrator' },
}

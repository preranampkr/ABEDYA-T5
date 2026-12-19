import { Bot, Brain, Eye, Radio, Users, type LucideIcon } from 'lucide-react'

/** One identity per agent, described by what it does for responders rather than how it works. */
export const AGENT_IDENTITY: Record<string, { icon: LucideIcon; role: string; short: string; page: string }> = {
  NIRIKSHA: { icon: Eye, role: 'Understanding incoming reports', short: 'Reports', page: '/ops/niriksha' },
  TATPAR: { icon: Brain, role: 'Assessing incident severity', short: 'Severity', page: '/ops/tatpar' },
  RAKSHA: { icon: Users, role: 'Coordinating rescue resources', short: 'Rescue teams', page: '/ops/raksha' },
  SANDESH: { icon: Radio, role: 'Managing alerts and advisories', short: 'Alerts', page: '/ops/sandesh' },
  ORCHESTRATOR: { icon: Bot, role: 'Coordinating the four and holding decisions for people', short: 'Automation and approvals', page: '/ops/orchestrator' },
}

/** What an agent proposal asks a person to do, in plain words. The action type stays visible in detail views. */
const ACTION_PHRASE: Record<string, string> = {
  'raksha.dispatch_unit': 'Send a rescue team',
  'raksha.reassign_unit': 'Change the assigned rescue team',
  'tatpar.verify_incident': 'Confirm the report is genuine',
  'tatpar.reassess': 'Re-check severity',
  'niriksha.replace_primary': 'Change the main report of an incident',
  'niriksha.consolidate': 'Group related reports',
  'sandesh.notify_citizen': 'Send an update to the person who reported',
  'sandesh.publish_advisory': 'Publish a public advisory',
}
export function actionPhrase(actionType: string): string {
  return ACTION_PHRASE[actionType] ?? actionType.split('.').pop()!.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
}

/** Severity colours shared by the map, the incident list and the legend. */
export const SEVERITY_COLOUR: Record<string, string> = { critical: '#ff5d5d', high: '#ff9f43', medium: '#f4cf63', low: '#8fd17a' }

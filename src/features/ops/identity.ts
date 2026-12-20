import { Bot, Brain, Eye, Radio, Users, type LucideIcon } from 'lucide-react'

/** One identity per agent, described by what it does for responders rather than how it works. */
export const AGENT_IDENTITY: Record<string, { icon: LucideIcon; role: string; short: string; page: string }> = {
  NIRIKSHA: { icon: Eye, role: 'Understanding incoming reports', short: 'Reports', page: '/ops/niriksha' },
  TATPAR: { icon: Brain, role: 'Assessing incident severity', short: 'Severity', page: '/ops/tatpar' },
  RAKSHA: { icon: Users, role: 'Coordinating rescue resources', short: 'Rescue teams', page: '/ops/raksha' },
  SANDESH: { icon: Radio, role: 'Citizen messages (in-app; advisories not delivered)', short: 'Messages', page: '/ops/sandesh' },
  ORCHESTRATOR: { icon: Bot, role: 'Coordinating the four and holding decisions for people', short: 'Automation and approvals', page: '/ops/orchestrator' },
}

/** What an agent proposal asks a person to do, in plain words. The action type stays visible in detail views. */
const ACTION_PHRASE: Record<string, string> = {
  'raksha.dispatch_unit': 'Send a rescue team',
  'raksha.review_response': 'Review the response (priority rise or blocked team)',
  'raksha.no_suitable_unit': 'No suitable unit is free: a person must arrange the response',
  'raksha.reassign_unit': 'Replace the blocked unit with a better placed one',
  'raksha.reinforce': 'Units that could reinforce (advice; arranged by a person)',
  'tatpar.verify_incident': 'Confirm the report is genuine',
  'tatpar.assess_incident': 'Assess severity',
  'tatpar.review_incident_priority': 'Review the incident priority',
  'niriksha.consolidate_report': 'Group related reports',
  'niriksha.replace_primary': 'Change the main report of an incident',
  'niriksha.record_risk': 'Record a flood risk assessment',
  'sandesh.citizen_update': 'Send an update to the person who reported',
  'sandesh.public_alert': 'Publish a public alert',
}
export function actionPhrase(actionType: string): string {
  return ACTION_PHRASE[actionType] ?? actionType.split('.').pop()!.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
}

/** Severity colours shared by the map, the incident list and the legend. */
export const SEVERITY_COLOUR: Record<string, string> = { critical: '#ff5d5d', high: '#ff9f43', medium: '#f4cf63', low: '#8fd17a' }

import { Bot, Brain, Eye, HeartHandshake, Radar, Radio, Users } from 'lucide-react'
import type { ModuleDefinition, WorkspaceRole } from '../types/domain'

export const modulesByRole: Record<WorkspaceRole, ModuleDefinition[]> = {
  victim: [
    {
      id: 'drishti',
      name: 'NIRIKSHA',
      summary: 'Weather, flood situation, official alerts and preparedness.',
      purpose: 'A place for verified environmental information and practical preparedness guidance.',
      path: '/victim/drishti',
      icon: Eye,
    },
    {
      id: 'sanket',
      name: 'SANKET',
      summary: 'SOS, citizen reports, location and assistance requests.',
      purpose: 'A structured way to prepare an assistance request and share a situation report.',
      path: '/victim/sanket',
      icon: Radio,
    },
    {
      id: 'punarjeev',
      name: 'PUNARJEEV',
      summary: 'Relief shelters, Bandhu family safe check-in, and rehabilitation claims.',
      purpose: 'Locate open relief shelters, register safe check-in for separated kin, and submit disaster compensation claims.',
      path: '/victim/punarjeev',
      icon: HeartHandshake,
    },
  ],
  helper: [
    {
      id: 'ops',
      name: 'OPERATIONS',
      summary: 'Integrated command centre: incidents, assessment, dispatch, messages and agents in one workspace.',
      purpose: 'One operational view across NIRIKSHA, TATPAR, RAKSHA, SANDESH and the orchestrator.',
      path: '/ops',
      icon: Radar,
    },
    {
      id: 'drishti',
      name: 'NIRIKSHA',
      summary: 'Incident intelligence: environmental monitoring and risk events.',
      purpose: 'NIRIKSHA (निरीक्षा, formerly DRISHTI) monitors environmental data and raises risk events for the other agents.',
      path: '/helper/drishti',
      icon: Eye,
    },
    {
      id: 'sanket',
      name: 'SANKET',
      summary: 'Citizen reports and assistance intake.',
      purpose: 'A future helper-side queue for reviewing citizen reports and triaging assistance needs.',
      path: '/helper/sanket',
      icon: Radio,
    },
    {
      id: 'medha',
      name: 'TATPAR',
      summary: 'Triage and assessment: priority, clustering and duplicate detection.',
      purpose: 'TATPAR (तत्पर, formerly MEDHA). Review SANKET incidents, compare possible duplicates, and prepare verified reports for response coordination.',
      path: '/helper/medha',
      icon: Brain,
    },
    {
      id: 'sena',
      name: 'RAKSHA',
      summary: 'Resource allocation and dispatch.',
      purpose: 'RAKSHA (रक्षा, formerly SENA). Authoritative dispatch, team mobilization, and field operation coordination for verified incidents.',
      path: '/helper/sena',
      icon: Users,
    },
    {
      id: 'agents',
      name: 'ORCHESTRATOR',
      summary: 'Autonomous agents, execution policies, approvals and simulations.',
      purpose: 'Supervise NIRIKSHA, TATPAR, RAKSHA and SANDESH: decisions awaiting approval, escalations, overrides and simulated scenarios.',
      path: '/helper/agents',
      icon: Bot,
    },
    {
      id: 'punarjeev',
      name: 'PUNARJEEV',
      summary: 'Relief camp capacities, safe check-in registry, logistics & rehabilitation.',
      purpose: 'Manage shelter occupancy, verify displaced persons, track supply requisitions, and review rehabilitation claims.',
      path: '/helper/punarjeev',
      icon: HeartHandshake,
    },
  ],
}

export const roleLabels: Record<WorkspaceRole, string> = {
  victim: 'Victim',
  helper: 'Helper',
}
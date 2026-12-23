// RAKSHA's resource rules, shared by the worker (worker/agents/raksha.ts) and the
// operations screens (Coordination Intelligence), so both use one implementation.
// Pure functions: no database access, no side effects.

export interface CandidateUnit {
  id: string
  name: string
  agency: string
  capabilities: string[]
  personnelCount: number
  distanceKm: number | null
  /** A less urgent incident this unit is also proposed for (not decided yet). */
  contestedBy?: string | null
}

const CATEGORY_CAPABILITIES: Record<string, string[]> = {
  flooding: ['water_rescue', 'evacuation'],
  waterlogging: ['evacuation', 'water_rescue'],
  blocked_road: ['debris_clearance'],
  damaged_infrastructure: ['debris_clearance', 'evacuation'],
  medical_assistance: ['medical_triage'],
  shelter_required: ['evacuation', 'supply_distribution'],
  food_water: ['supply_distribution'],
  other: [],
}

const NEED_CAPABILITIES: Record<string, string[]> = {
  rescue: ['water_rescue'],
  medical: ['medical_triage'],
  evacuation: ['evacuation'],
  food_water: ['supply_distribution'],
  shelter: ['supply_distribution'],
  transport: ['evacuation'],
}

export function requiredCapabilities(category: string, needs: string[]): string[] {
  return [...new Set([...(CATEGORY_CAPABILITIES[category] ?? []), ...needs.flatMap((n) => NEED_CAPABILITIES[n] ?? [])])]
}

/**
 * Deterministic ranking: most required capabilities first, then nearest
 * (unknown distance last), then largest team, then id for a stable order.
 */
export function rankUnits(units: CandidateUnit[], required: string[]): Array<CandidateUnit & { matched: number }> {
  return units
    .map((unit) => ({ ...unit, matched: required.filter((cap) => unit.capabilities.includes(cap)).length }))
    .filter((unit) => required.length === 0 || unit.matched > 0)
    .sort(
      (a, b) =>
        b.matched - a.matched ||
        Number(Boolean(a.contestedBy)) - Number(Boolean(b.contestedBy)) ||
        (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY) ||
        b.personnelCount - a.personnelCount ||
        a.id.localeCompare(b.id),
    )
}

export interface UnitOption extends CandidateUnit { status: string; assignedIncidentId: string | null; proposedFor?: string | null }
export interface ConsideredUnit { id: string; name: string; status: string; distanceKm: number | null; matched: number; reasons: string[] }

/** Why each unit in scope cannot serve the incident now (closest and most capable first). */
export function explainUnits(options: UnitOption[], required: string[]): ConsideredUnit[] {
  return options
    .map((u) => {
      const matched = required.filter((c) => u.capabilities.includes(c)).length
      const missing = required.filter((c) => !u.capabilities.includes(c))
      const reasons: string[] = []
      if (u.status === 'deployed' || u.assignedIncidentId) reasons.push(`deployed on ${u.assignedIncidentId ?? 'another incident'}`)
      else if (u.status === 'rest') reasons.push('resting or under maintenance')
      else if (u.status !== 'available') reasons.push(`status ${u.status}`)
      else if (u.proposedFor) reasons.push(`proposed for ${u.proposedFor}, waiting for a decision`)
      if (required.length && matched === 0) reasons.push(`has none of the required capabilities (${required.join(', ')})`)
      else if (missing.length) reasons.push(`missing ${missing.join(', ')}`)
      return { id: u.id, name: u.name, status: u.status, distanceKm: u.distanceKm, matched, reasons }
    })
    .sort((a, b) => b.matched - a.matched || (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id))
}

/** Concrete next actions for a person, from the units that could help once free. */
export function nextSteps(considered: ConsideredUnit[], required: string[]): string[] {
  const capable = considered.filter((u) => u.matched > 0 || required.length === 0)
  const steps: string[] = []
  for (const u of capable.filter((x) => x.reasons.some((r) => r.startsWith('deployed'))).slice(0, 2)) {
    steps.push(`Free ${u.name}: resolve or cancel its dispatch (${u.reasons.find((r) => r.startsWith('deployed'))})`)
  }
  for (const u of capable.filter((x) => x.reasons.some((r) => r.startsWith('proposed for'))).slice(0, 2)) {
    steps.push(`Decide ${u.name}'s waiting proposal first (${u.reasons.find((r) => r.startsWith('proposed for'))})`)
  }
  for (const u of capable.filter((x) => x.status === 'rest').slice(0, 2)) steps.push(`Bring ${u.name} back from rest if it can be made ready`)
  steps.push(`Request a unit with ${required.join(', ') || 'general response'} capability from outside the current pool`)
  steps.push('If anyone is in immediate danger, coordinate by phone with local responders')
  return steps
}

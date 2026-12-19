import type { RiskLevel } from '../../packages/contracts/index.ts'
import type { Agent } from './types.ts'

export const NIRIKSHA_ALGORITHM = 'niriksha-thresholds-1'

export interface ObservationMetrics {
  precipitation_mm?: number
  precipitation_24h_mm?: number
  wind_speed_kmh?: number
  river_level_m?: number
  river_danger_level_m?: number
}

/** Deterministic, explainable flood-risk scoring from one observation. */
export function scoreRisk(metrics: ObservationMetrics): { level: RiskLevel; score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 0
  const rain24 = Number(metrics.precipitation_24h_mm ?? 0)
  const rainNow = Number(metrics.precipitation_mm ?? 0)
  const wind = Number(metrics.wind_speed_kmh ?? 0)
  if (rain24 > 0) {
    const points = Math.min(50, Math.round(rain24 * 0.4))
    score += points
    reasons.push(`${rain24} mm rain in 24 h (+${points})`)
  }
  if (rainNow >= 10) {
    score += 15
    reasons.push(`${rainNow} mm/h current rain (+15)`)
  }
  if (wind >= 50) {
    score += 10
    reasons.push(`${wind} km/h wind (+10)`)
  }
  if (metrics.river_level_m != null && metrics.river_danger_level_m != null) {
    if (metrics.river_level_m >= metrics.river_danger_level_m) {
      score += 40
      reasons.push(`river at ${metrics.river_level_m} m, at or above danger level ${metrics.river_danger_level_m} m (+40)`)
    } else if (metrics.river_level_m >= metrics.river_danger_level_m * 0.9) {
      score += 20
      reasons.push(`river at ${metrics.river_level_m} m, within 10% of danger level (+20)`)
    }
  }
  score = Math.min(100, score)
  const level: RiskLevel = score >= 75 ? 'severe' : score >= 50 ? 'high' : score >= 25 ? 'moderate' : 'low'
  if (reasons.length === 0) reasons.push('no significant rainfall, wind or river readings')
  return { level, score, reasons }
}

export const niriksha: Agent = {
  name: 'NIRIKSHA',
  async handle(task, { db }) {
    if (task.event.type !== 'observation.recorded') return []
    const observationId = String(task.event.payload.observationId ?? task.event.aggregateId)
    const observation = await db.rpc<{ id: string; district: string; metrics: ObservationMetrics } | null>(
      'agent_observation_context',
      { p_observation_id: observationId },
    )
    if (!observation) return []
    const risk = scoreRisk(observation.metrics)
    return [
      {
        actionType: 'niriksha.record_risk',
        targetId: observation.id,
        args: { observationId: observation.id, ...risk, algorithmVersion: NIRIKSHA_ALGORITHM },
        rationale: `${observation.district}: ${risk.level} risk (score ${risk.score}). ${risk.reasons.join('; ')}.`,
        idempotencyKey: `niriksha.risk:${observation.id}`,
      },
    ]
  },
}

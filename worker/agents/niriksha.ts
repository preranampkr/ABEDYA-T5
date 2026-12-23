import { embeddingsClientFromEnv, semanticEvidence } from '../semantic/embeddings.ts'
import type { RiskLevel } from '../../packages/contracts/index.ts'
import { describeEnvironment, NIRIKSHA_ENV_ALGORITHM, scoreEnvironment, type EnvKind } from '../../packages/environment/index.ts'
import { describeAccess, loadEnvironment, loadIncident, type Agent, type QuietEvidence } from './types.ts'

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

interface MatchCandidate {
  incidentId: string
  matchedReportId: string
  band: 'link' | 'review' | 'possibly_related'
  score: number
  reasons: string[]
  /** Life-safety contradictions with that incident's reports (kept for review, never linked automatically). */
  conflicts?: Array<{ statement: string }>
}

interface ReportContext {
  reportId: string
  category: string
  locality: string
  district: string
  activeIncidentId: string | null
  match: {
    decision: 'new' | 'link' | 'review' | 'none'
    incidentId: string | null
    score: number | null
    reasons: string[]
    ambiguous: boolean
    contradicted?: boolean
    candidates: MatchCandidate[]
  } | null
}

interface IncidentReviewContext {
  incidentId: string
  status: string
  primaryReportId: string | null
  primaryReviewReason: string | null
  linkedCandidates: Array<{ reportId: string; score: number | null }>
}

/**
 * Consolidation: the database decides the match (niriksha_match_report) and
 * decides it again under locks when the action runs, so a plan made on stale
 * data fails as stale_consolidation and is re-planned on the next attempt.
 */
async function consolidate(task: Parameters<Agent['handle']>[0], db: Parameters<Agent['handle']>[1]['db']) {
  const reportId = String(task.event.payload.reportId ?? task.event.aggregateId)
  const context = await db.rpc<ReportContext | null>('niriksha_report_context', { p_report_id: reportId })
  if (!context || context.activeIncidentId || !context.match || context.match.decision === 'none') return []
  const { match } = context
  const decision = match.decision as 'new' | 'link' | 'review'
  const summary =
    decision === 'link'
      ? `Same incident as ${match.incidentId} (score ${match.score}): ${match.reasons.join('; ')}.`
      : decision === 'review'
        ? `Possible duplicate of ${match.candidates.map((c) => `${c.incidentId} (${c.score})`).join(', ')}${match.ambiguous ? ', ambiguous' : ''}; kept separate for a helper to review.`
          + (match.contradicted
            ? ` Conflicting details: ${match.candidates.flatMap((c) => c.conflicts ?? []).map((x) => x.statement).join('; ')}.`
            : '')
        : 'No matching open incident; opening a new incident.'
  // Optional local similarity model: advisory evidence only, never part of the decision.
  const candidateIds = [...new Set(match.candidates.map((c) => c.matchedReportId).filter(Boolean))]
  let semantic: Awaited<ReturnType<typeof semanticEvidence>> = { available: false, reason: 'no candidate reports to compare' }
  if (candidateIds.length) {
    const texts = (await db.rpc<Array<{ id: string; text: string }>>('agent_report_texts', { p_ids: [reportId, ...candidateIds] })) ?? []
    const own = texts.find((x) => x.id === reportId)?.text ?? ''
    semantic = await semanticEvidence(embeddingsClientFromEnv(), own, texts.filter((x) => x.id !== reportId).map((x) => ({ reportId: x.id, text: x.text })))
  }
  const semanticNote = !candidateIds.length ? ''
    : semantic.available
      ? ` Semantic similarity (advisory, local model ${semantic.model}): ${(semantic.similarities ?? []).map((x) => `${x.reportId} ${x.cosine}`).join(', ')}.`
      : ` Semantic model not used (${semantic.reason}); rules only.`
  // Environmental context: corroborating evidence for the reviewer only. It never decides a link,
  // never opens an incident and never changes the report.
  const env = describeEnvironment(await loadEnvironment(db, (await loadIncident(db, reportId))?.report))
  const envNote = env.lines.length ? ` Environment (context only): ${env.lines.join(' ')}` : ''
  return [
    {
      actionType: 'niriksha.consolidate_report' as const,
      targetId: reportId,
      args: { reportId, decision, incidentId: decision === 'link' ? match.incidentId : null, score: match.score, candidates: match.candidates, semantic, environment: env },
      rationale: `${context.category} report in ${context.locality}, ${context.district}. ${summary}${semanticNote}${envNote}`,
      // One plan per attempt: a stale plan fails and the retry decides again.
      idempotencyKey: `niriksha.consolidate:${reportId}:${task.event.id}:${task.attempt}`,
    },
  ]
}

async function reviewPrimary(task: Parameters<Agent['handle']>[0], db: Parameters<Agent['handle']>[1]['db']) {
  const incidentId = String(task.event.payload.incidentId ?? task.event.aggregateId)
  const incident = await db.rpc<IncidentReviewContext | null>('niriksha_incident_context', { p_incident_id: incidentId })
  if (!incident || incident.status !== 'open' || !incident.primaryReviewReason) return []
  const replacement = incident.linkedCandidates[0]
  const why = incident.primaryReviewReason === 'primary_disputed' ? 'was disputed' : 'was withdrawn'
  return [
    {
      actionType: 'niriksha.replace_primary' as const,
      targetId: incidentId,
      args: replacement
        ? { incidentId, newReportId: replacement.reportId, close: false, reason: `Primary ${incident.primaryReportId} ${why}` }
        : { incidentId, newReportId: null, close: true, reason: `Primary ${incident.primaryReportId} ${why}; no other report remains` },
      rationale: replacement
        ? `Primary report ${incident.primaryReportId} ${why}. Proposing ${replacement.reportId} as the new primary; existing dispatch orders keep their report.`
        : `Primary report ${incident.primaryReportId} ${why} and no linked report can replace it; proposing to close ${incidentId}.`,
      idempotencyKey: `niriksha.replace_primary:${incidentId}:${task.event.id}`,
    },
  ]
}

/**
 * Quiet areas: an area that was reporting went silent while conditions or access got worse. The
 * database decides whether the evidence holds (and decides again when the action runs); NIRIKSHA
 * explains it. Information for a person: never treated as proof of danger or of safety.
 */
async function flagQuietArea(task: Parameters<Agent['handle']>[0], db: Parameters<Agent['handle']>[1]['db']) {
  const reportId = String(task.event.payload.reportId ?? task.event.aggregateId)
  const quietMinutes = Number(task.event.payload.quietMinutes ?? 60)
  const ev = await db.rpc<QuietEvidence | null>('niriksha_quiet_area_evidence', { p_report_id: reportId, p_quiet_minutes: quietMinutes })
  if (!ev) return []
  const known = [
    `${ev.reportCount} reports from ${ev.locality} ${ev.firstReportAt.slice(11, 16) === ev.lastReportAt.slice(11, 16) ? `at ${ev.lastReportAt.slice(11, 16)}` : `between ${ev.firstReportAt.slice(11, 16)} and ${ev.lastReportAt.slice(11, 16)}`} UTC, then none for ${ev.quietMinutes} min`,
    `still open: ${ev.incidentIds.join(', ')}`,
    ev.lastKnownTrapped ? `last known: ${ev.lastKnownTrapped} people trapped` : null,
    ev.risk ? `${ev.risk.level} environmental risk${ev.risk.distanceKm != null ? ` ${ev.risk.distanceKm} km away` : ' in the district'} (${ev.risk.kind === 'model_estimate' ? 'model estimate, not a measurement' : ev.risk.source})` : null,
    ...describeAccess(ev.access),
  ].filter(Boolean)
  return [{
    actionType: 'niriksha.flag_quiet_area' as const,
    targetId: reportId,
    args: { evidence: ev, quietMinutes },
    rationale: `${ev.locality}, ${ev.district} went quiet. Known: ${known.join('; ')}. Not known: ${ev.unknown.join('; ')}. ` +
      `This is an information gap, not a confirmed emergency. Clears when: ${ev.clearsWhen.join('; ')}.`,
    idempotencyKey: `niriksha.flag_quiet:${reportId}`,
  }]
}

export const niriksha: Agent = {
  name: 'NIRIKSHA',
  async handle(task, { db }) {
    if (task.event.type === 'incident.reported') return consolidate(task, db)
    if (task.event.type === 'incident.primary_review_needed') return reviewPrimary(task, db)
    if (task.event.type === 'area.quiet_detected') return flagQuietArea(task, db)
    if (task.event.type !== 'observation.recorded') return []
    const observationId = String(task.event.payload.observationId ?? task.event.aggregateId)
    const observation = await db.rpc<{ id: string; district: string; metrics: ObservationMetrics; kind?: EnvKind | null; source?: string; sourceTime?: string | null } | null>(
      'agent_observation_context',
      { p_observation_id: observationId },
    )
    if (!observation) return []
    if (observation.kind) {
      // New feeds: forecasts and satellite passes are context, never a risk record. Model estimates
      // give a rainfall indicator (capped at moderate); only fresh data, and only when there is a signal.
      if (observation.kind !== 'model_estimate' && observation.kind !== 'observed') return []
      if (!observation.sourceTime || Date.now() - Date.parse(observation.sourceTime) > 150 * 60_000) return []
      const env = scoreEnvironment(observation.metrics as Record<string, unknown>, observation.kind)
      if (env.score === 0) return []
      const { basis, ...risk } = env
      return [{
        actionType: 'niriksha.record_risk',
        targetId: observation.id,
        args: { observationId: observation.id, ...risk, algorithmVersion: NIRIKSHA_ENV_ALGORITHM, kind: observation.kind, basis },
        rationale: `${observation.district} (${observation.source}): ${risk.level} rainfall indicator (score ${risk.score}), ${basis}. ${risk.reasons.join('; ')}. Not evidence of flooding.`,
        idempotencyKey: `niriksha.risk:${observation.id}`,
      }]
    }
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

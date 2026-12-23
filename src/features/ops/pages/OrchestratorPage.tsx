import { useEffect, useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import { actionStatus, AGENT_ORDER, AUTONOMY_RULES, earnedAutonomy, eventTitle, incidentOfReport, inScope, isPendingDecision, summariseAgents, type DecidedAction, type PolicyRow } from '../model'
import { ActionStatusTag, Age, DecisionCard, Filter, Kpi, Notice, Panel, ReasonAction, SimTag } from '../ui'

const MODES = ['shadow', 'supervised', 'automatic', 'escalation'] as const
const MODE_HELP: Record<string, string> = {
  shadow: 'Shadow: the proposal is recorded only, never executed.',
  supervised: 'Supervised: a person must approve before it runs.',
  automatic: 'Automatic: runs if every guard passes; otherwise escalates.',
  escalation: 'Escalation: always handed to a person.',
}

export default function OrchestratorPage() {
  const { snapshot, scope, now, loadedAt, errors, role, run } = useOps()
  const loading = loadedAt === null
  const isAdmin = role === 'admin'
  const [agent, setAgent] = useState<string>('all')
  const [status, setStatus] = useState<string>('all')
  const incidentOf = incidentOfReport(snapshot)

  const agents = summariseAgents(snapshot, now)
  const actions = (snapshot.actions ?? []).filter((a) => inScope(a.simulated, scope))
  const decisions = actions.filter(isPendingDecision)
  const history = actions.filter((a) => (agent === 'all' || a.agent === agent) && (status === 'all' || a.status === status))
  const tasks = (snapshot.tasks ?? []).filter((t) => inScope(!!t.simulation_run_id, scope))
  const dead = tasks.filter((t) => t.status === 'dead')
  const failed = actions.filter((a) => a.status === 'failed')
  const events = (snapshot.events ?? []).filter((e) => inScope(!!e.simulation_run_id, scope)).slice(0, 60)
  const controls = snapshot.controls
  const statuses = [...new Set((snapshot.actions ?? []).map((a) => a.status))].sort()

  return (
    <div className="ops-page" data-agent="ORCHESTRATOR">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Orchestrator</p>
          <h1>Autonomous operations</h1>
          <p>Every agent proposal passes the executor: policy mode, the global cap and deterministic guards decide whether it runs, waits for a person, or is only recorded. An LLM never authorises a consequential action.</p>
        </div>
      </header>

      <div className="ops-kpis">
        <Kpi label="Decisions waiting" value={loading ? '…' : decisions.length} tone={decisions.length ? 'warn' : 'good'} />
        <Kpi label="Tasks pending" value={loading ? '…' : tasks.filter((t) => t.status === 'pending').length} />
        <Kpi label="Tasks running" value={loading ? '…' : tasks.filter((t) => t.status === 'running').length} />
        <Kpi label="Dead tasks" value={loading ? '…' : dead.length} tone={dead.length ? 'bad' : 'good'} />
        <Kpi label="Failed actions" value={loading ? '…' : failed.length} tone={failed.length ? 'bad' : 'good'} />
        <Kpi label="Global mode cap" value={controls?.global_mode_cap ?? '—'} hint={controls?.reason ?? undefined} />
      </div>

      <Panel title="Agents" subtitle="Worker heartbeat, queue and controls" loading={loading} error={errors.agents ?? null}>
        <div className="ops-agents">
          {agents.map((a) => (
            <article key={a.agent} className="ops-agent" data-agent={a.agent}>
              <header>
                <strong>{a.agent}</strong> <span className="ops-muted">{a.nativeName}</span>
                <span className={`ops-tag ${a.enabled ? 'ops-tag-real' : 'ops-phase-failed'}`}>{a.enabled ? 'enabled' : 'disabled'}</span>
              </header>
              <p className={`ops-beat ops-beat-${a.heartbeat}`}>Worker {a.heartbeat === 'live' ? 'running' : a.heartbeat === 'stale' ? 'not running' : 'never started'} · heartbeat <Age at={a.lastHeartbeatAt} /></p>
              <p className="ops-muted">{a.pending} pending · {a.running} running · {a.dead} dead · {a.failedActions} failed actions · {a.pendingDecisions} decisions</p>
              {isAdmin && (
                <ReasonAction label={a.enabled ? 'Disable agent' : 'Enable agent'} tone={a.enabled ? 'danger' : 'primary'} placeholder="Reason (at least 5 characters, recorded)"
                  onSubmit={(reason) => run('agent', () => ops.setAgentEnabled(a.agent, !a.enabled, reason))} />
              )}
            </article>
          ))}
        </div>
        {isAdmin && <CapControl />}
        {!isAdmin && <p className="ops-muted">Only administrators can change agents, policies or the global cap.</p>}
      </Panel>

      <Panel title="Pending decisions" subtitle="Approve to run the action through the same authorised function a person would use; reject to close it. Neither is reversible." loading={loading} error={errors.actions ?? null} empty={decisions.length === 0} emptyText="No decisions are waiting.">
        <div className="ops-stack">
          {decisions.map((a) => <DecisionCard key={a.id} action={a} incidentId={incidentOf.get(a.target_id) ?? (a.target_id.startsWith('INC-') ? a.target_id : null)} />)}
        </div>
      </Panel>

      <EarnedAutonomy />

      <Panel title="Execution policies" subtitle={<>{Object.values(MODE_HELP).join(' ')} The global cap limits every policy.</>} loading={loading} error={errors.policies ?? null}>
        <table className="ops-table">
          <thead><tr><th>Action</th><th>Agent</th><th>Real records</th><th>Simulated</th><th>Approver</th><th>Consequential</th>{isAdmin && <th />}</tr></thead>
          <tbody>
            {AGENT_ORDER.flatMap((name) => (snapshot.policies ?? []).filter((p) => p.agent === name)).map((p) => <PolicyRowView key={p.action_type} policy={p} isAdmin={isAdmin} />)}
          </tbody>
        </table>
      </Panel>

      <div className="ops-grid ops-grid-2">
        <Panel title="Failed and dead work" subtitle="Tasks that exhausted their retries, and actions that failed" loading={loading} error={errors.tasks ?? null} empty={dead.length === 0 && failed.length === 0} emptyText="Nothing has failed.">
          {dead.length > 0 && (
            <ul className="ops-list ops-list-compact">
              {dead.slice(0, 20).map((t) => <li key={t.id}><strong>{t.agent}</strong> task {t.id} (event {t.event_id}) · {t.attempt}/{t.max_attempts} attempts · <Age at={t.updated_at} /><br /><span className="ops-state-error">{t.last_error ?? 'no error recorded'}</span></li>)}
            </ul>
          )}
          {failed.length > 0 && (
            <ul className="ops-list ops-list-compact">
              {failed.slice(0, 20).map((a) => <li key={a.id}><strong>{a.agent}</strong> <code>{a.action_type}</code> → <code>{a.target_id}</code> <Age at={a.created_at} /><br /><span className="ops-state-error">{a.error?.message ?? a.error?.code}</span></li>)}
            </ul>
          )}
          <Notice>Retries are made by the worker within each task's retry limit. There is no authorised way to re-queue a dead task from the interface.</Notice>
        </Panel>
        <Panel title="Event stream" subtitle="Most recent domain events routed to agents" loading={loading} error={errors.events ?? null} empty={events.length === 0} emptyText="No events.">
          <ul className="ops-list ops-list-compact">
            {events.map((e) => <li key={e.id}><span className="ops-mono">#{e.id}</span> {eventTitle(e.event_type)} <code>{e.aggregate_id}</code> {e.simulation_run_id && <SimTag simulated />} <Age at={e.created_at} /></li>)}
          </ul>
        </Panel>
      </div>

      <Panel title="Action history and audit trail" subtitle="Every agent proposal, how it was resolved and who decided" loading={loading} error={errors.actions ?? null}
        actions={<>
          <Filter label="Agent" value={agent} onChange={setAgent} options={[['all', 'All'], ...AGENT_ORDER.map((a) => [a, a] as [string, string])]} />
          <Filter label="Status" value={status} onChange={setStatus} options={[['all', 'All'], ...statuses.map((s) => [s, actionStatus(s).label] as [string, string])]} />
        </>}
        empty={history.length === 0} emptyText="No actions match these filters.">
        <table className="ops-table">
          <thead><tr><th>When</th><th>Agent</th><th>Action</th><th>Target</th><th>Mode</th><th>Outcome</th><th>Decided</th></tr></thead>
          <tbody>
            {history.slice(0, 150).map((a) => (
              <tr key={a.id}>
                <td><Age at={a.created_at} /></td>
                <td>{a.agent}</td>
                <td><code>{a.action_type}</code><br /><span className="ops-muted ops-clip" title={a.rationale ?? ''}>{a.rationale}</span></td>
                <td><code>{a.target_id}</code> <SimTag simulated={a.simulated} /></td>
                <td>{a.resolved_mode}</td>
                <td><ActionStatusTag status={a.status} />{a.executed_by_kind && <span className="ops-muted"> by {a.executed_by_kind}</span>}</td>
                <td>{a.decided_at ? <><Age at={a.decided_at} />{a.decision_reason && <><br /><span className="ops-muted">{a.decision_reason}</span></>}</> : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </div>
  )
}

const ADVICE_TAG: Record<string, { label: string; tone: string }> = {
  by_design: { label: 'Stays with a person', tone: '' },
  earned: { label: 'Earned: may step up', tone: 'ops-tag-ok' },
  lost: { label: 'Consider stricter', tone: 'ops-tag-bad' },
  keep: { label: 'Keep as is', tone: '' },
  too_few: { label: 'Too few decisions', tone: '' },
}

/** How often people agreed with each kind of proposal, and whether that suggests a policy change. Advice only. */
function EarnedAutonomy() {
  const { snapshot } = useOps()
  const [decided, setDecided] = useState<DecidedAction[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    ops.decidedActions().then((d) => { if (live) setDecided(d) }).catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load decisions') })
    return () => { live = false }
  }, [])
  const rows = decided && snapshot.policies ? earnedAutonomy(decided, snapshot.reports ?? [], snapshot.policies)
    .sort((a, b) => AGENT_ORDER.indexOf(a.agent as never) - AGENT_ORDER.indexOf(b.agent as never) || b.decisions - a.decisions) : null
  return (
    <Panel title="Earned autonomy" loading={rows === null && !error} error={error}
      subtitle={`Autonomy is earned from a track record, and a person grants it. For each kind of proposal: how often people agreed. A step towards more independence is suggested after ${AUTONOMY_RULES.minToEarn} decisions with ${AUTONOMY_RULES.earnAt * 100}% agreement; a stricter mode below ${AUTONOMY_RULES.loseBelow * 100}% after ${AUTONOMY_RULES.minToLose}. Live work and drills count; staging test records do not. Nothing here changes a policy.`}>
      <div style={{ overflowX: 'auto' }}><table className="ops-table">
        <thead><tr><th>Action</th><th>Mode now</th><th>Agreed</th><th>Rejected</th><th>Agreement</th><th>Advice</th><th>Why</th></tr></thead>
        <tbody>
          {(rows ?? []).map((r) => (
            <tr key={r.actionType}>
              <td><code>{r.actionType}</code></td>
              <td>{r.mode}</td>
              <td>{r.approved}</td>
              <td>{r.rejected}</td>
              <td>{r.agreement === null ? '—' : `${Math.round(r.agreement * 100)}%`}</td>
              <td><span className={`ops-tag ${ADVICE_TAG[r.advice].tone}`}>{ADVICE_TAG[r.advice].label}{r.suggestedMode ? `: ${r.suggestedMode}` : ''}</span></td>
              <td className="ops-muted" style={{ whiteSpace: 'normal', minWidth: '18rem' }}>{r.explanation}{r.refusedAtFinalCheck ? ` ${r.refusedAtFinalCheck} approved ${r.refusedAtFinalCheck === 1 ? 'proposal was' : 'proposals were'} then refused by the final safety check.` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </Panel>
  )
}

function CapControl() {
  const { snapshot, run } = useOps()
  const [mode, setMode] = useState(snapshot.controls?.global_mode_cap ?? 'automatic')
  return (
    <div className="ops-cap">
      <ReasonAction label="Change global cap" tone="neutral" placeholder="Reason (at least 5 characters, recorded)" onSubmit={(reason) => run('cap', () => ops.setCap(mode, reason))}>
        <Filter label="Cap" value={mode} onChange={setMode} options={[['shadow', 'Shadow: record only'], ['supervised', 'Supervised: approve everything'], ['automatic', 'Automatic: per policy']]} />
      </ReasonAction>
    </div>
  )
}

function PolicyRowView({ policy, isAdmin }: { policy: PolicyRow; isAdmin: boolean }) {
  const { run } = useOps()
  const [real, setReal] = useState(policy.mode_real)
  const [sim, setSim] = useState(policy.mode_simulated)
  const changed = real !== policy.mode_real || sim !== policy.mode_simulated
  return (
    <tr>
      <td><code>{policy.action_type}</code><br /><span className="ops-muted">{policy.description}</span></td>
      <td>{policy.agent}</td>
      <td>{isAdmin ? <select value={real} onChange={(e) => setReal(e.target.value)} aria-label={`${policy.action_type} mode for real records`}>{MODES.map((m) => <option key={m}>{m}</option>)}</select> : <span title={MODE_HELP[policy.mode_real]}>{policy.mode_real}</span>}</td>
      <td>{isAdmin ? <select value={sim} onChange={(e) => setSim(e.target.value)} aria-label={`${policy.action_type} mode for simulated records`}>{MODES.map((m) => <option key={m}>{m}</option>)}</select> : <span title={MODE_HELP[policy.mode_simulated]}>{policy.mode_simulated}</span>}</td>
      <td>{policy.approver_role}</td>
      <td>{policy.consequential ? 'yes' : 'no'}</td>
      {isAdmin && (
        <td>{changed && <ReasonAction label="Save" placeholder="Reason (at least 5 characters, recorded)" onSubmit={(reason) => run('policy', () => ops.setPolicy(policy.action_type, real, sim, reason))} />}</td>
      )}
    </tr>
  )
}

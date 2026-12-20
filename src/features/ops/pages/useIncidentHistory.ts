import { useEffect, useState } from 'react'
import { useOps } from '../OpsContext'
import { ops } from '../data'
import type { IncidentHistory } from '../model'

/** The server history for one incident, reloaded whenever the workspace data refreshes. */
export function useIncidentHistory(incidentId: string): { history: IncidentHistory | null; error: string | null; loading: boolean } {
  const { loadedAt } = useOps()
  const [state, setState] = useState<{ history: IncidentHistory | null; error: string | null; loading: boolean }>({ history: null, error: null, loading: true })
  useEffect(() => {
    let live = true
    ops.incidentHistory(incidentId)
      .then((history) => { if (live) setState({ history, error: null, loading: false }) })
      .catch((e: unknown) => { if (live) setState((s) => ({ ...s, error: e instanceof Error ? e.message : 'Could not load the history', loading: false })) })
    return () => { live = false }
  }, [incidentId, loadedAt])
  return state
}

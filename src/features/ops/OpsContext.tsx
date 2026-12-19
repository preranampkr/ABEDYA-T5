import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../../app/AuthContext'
import { loadSnapshot, type LoadResult } from './data'
import { buildIncidents, EMPTY_SNAPSHOT, type IncidentView, type Scope, type Snapshot } from './model'

const REFRESH_MS = 30_000

interface OpsState {
  snapshot: Snapshot
  errors: LoadResult['errors']
  incidents: IncidentView[]
  loadedAt: number | null
  loading: boolean
  fatalError: string | null
  now: number
  scope: Scope
  setScope: (scope: Scope) => void
  refresh: () => Promise<void>
  /** Runs an authorised mutation, then reloads. Returns an error message or null. */
  run: (label: string, fn: () => Promise<unknown>) => Promise<string | null>
  busy: string | null
  role: 'helper' | 'admin'
}

const OpsContext = createContext<OpsState | null>(null)

export function OpsProvider({ children }: { children: ReactNode }) {
  const { profile } = useAuth()
  const [result, setResult] = useState<LoadResult>({ snapshot: EMPTY_SNAPSHOT, errors: {} })
  const [loadedAt, setLoadedAt] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [fatalError, setFatalError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState<string | null>(null)
  const [params, setParams] = useSearchParams()
  const inFlight = useRef(false)

  const scopeParam = params.get('scope')
  const scope: Scope = scopeParam === 'real' || scopeParam === 'simulated' ? scopeParam : 'all'
  const setScope = useCallback((next: Scope) => {
    setParams((current) => {
      const copy = new URLSearchParams(current)
      if (next === 'all') copy.delete('scope')
      else copy.set('scope', next)
      return copy
    }, { replace: true })
  }, [setParams])

  const refresh = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    setLoading(true)
    try {
      const next = await loadSnapshot()
      setResult(next)
      setLoadedAt(Date.now())
      setFatalError(null)
    } catch (error) {
      setFatalError(error instanceof Error ? error.message : 'The workspace could not be loaded.')
    } finally {
      inFlight.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // First load on the next tick, then poll while the tab is visible.
    const first = window.setTimeout(() => void refresh(), 0)
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, REFRESH_MS)
    const tick = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(poll)
      window.clearInterval(tick)
    }
  }, [refresh])

  const run = useCallback(async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label)
    try {
      await fn()
      await refresh()
      return null
    } catch (error) {
      return error instanceof Error ? error.message : 'The request could not be completed.'
    } finally {
      setBusy(null)
    }
  }, [refresh])

  const incidents = useMemo(() => buildIncidents(result.snapshot), [result.snapshot])
  const value: OpsState = {
    snapshot: result.snapshot,
    errors: result.errors,
    incidents,
    loadedAt,
    loading,
    fatalError,
    now,
    scope,
    setScope,
    refresh,
    run,
    busy,
    role: profile?.role === 'admin' ? 'admin' : 'helper',
  }
  return <OpsContext.Provider value={value}>{children}</OpsContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useOps(): OpsState {
  const value = useContext(OpsContext)
  if (!value) throw new Error('useOps must be used inside OpsProvider')
  return value
}

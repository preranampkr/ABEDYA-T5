import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../../app/AuthContext'
import { loadSnapshot, type LoadResult } from './data'
import { buildIncidents, EMPTY_SNAPSHOT, isolateSnapshot, scopeOf, type DatasetMode, type IncidentView, type Scope, type Snapshot } from './model'

const REFRESH_MS = 15_000

interface OpsState {
  snapshot: Snapshot
  errors: LoadResult['errors']
  incidents: IncidentView[]
  loadedAt: number | null
  loading: boolean
  fatalError: string | null
  now: number
  /** Which dataset this screen shows: live (default), a replay, or everything for QA. */
  mode: DatasetMode
  setMode: (mode: DatasetMode) => void
  /** The real/simulated scope implied by the mode. */
  scope: Scope
  /** Staging validation fixtures removed from this view (always 0 in QA mode). */
  hidden: { reports: number; units: number }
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

  const modeParam = params.get('mode')
  const mode: DatasetMode = modeParam === 'replay' || modeParam === 'qa' ? modeParam : 'live_demo'
  const scope = scopeOf(mode)
  const setMode = useCallback((next: DatasetMode) => {
    setParams((current) => {
      const copy = new URLSearchParams(current)
      copy.delete('scope')
      if (next === 'live_demo') copy.delete('mode')
      else copy.set('mode', next)
      return copy
    }, { replace: true })
  }, [setParams])
  const modeRef = useRef(mode)
  useLayoutEffect(() => { modeRef.current = mode }, [mode])

  const refresh = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    setLoading(true)
    try {
      const next = await loadSnapshot(modeRef.current)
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
    // Coming back to the tab refreshes at once, so a field update is never minutes late.
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(poll)
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [refresh])

  // A new dataset mode needs new server figures.
  useEffect(() => { void refresh() }, [mode, refresh])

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

  const isolated = useMemo(() => isolateSnapshot(result.snapshot, mode), [result.snapshot, mode])
  const incidents = useMemo(() => buildIncidents(isolated.snapshot), [isolated.snapshot])
  const value: OpsState = {
    snapshot: isolated.snapshot,
    errors: result.errors,
    incidents,
    loadedAt,
    loading,
    fatalError,
    now,
    mode,
    setMode,
    scope,
    hidden: isolated.hidden,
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

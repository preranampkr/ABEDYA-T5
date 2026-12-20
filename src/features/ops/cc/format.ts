export const PRIORITY_WORD: Record<string, string> = { critical: 'CRIT', high: 'HIGH', medium: 'MED', low: 'LOW' }

/** Local wall-clock time, 24 h, seconds: the precision a log needs. */
export function clock(iso: string | null | undefined, seconds = true): string {
  if (!iso) return '--:--'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--:--'
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false })
}

export function minutesLabel(minutes: number): string {
  return minutes < 60 ? `${minutes} MIN` : `${Math.floor(minutes / 60)} H ${minutes % 60} MIN`
}

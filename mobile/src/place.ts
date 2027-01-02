// Positions without a map: distance and direction from this phone, worked out on the phone.
// No map tiles, so it works with no internet and no download before the flood.
import type { SetuRecord } from '../../packages/setu/index.ts'

export interface Fix { lat: number; lng: number; acc: number; at: number }

const num = (r: SetuRecord, f: string) => {
  const v = r.fields[f]?.[0]?.value
  const n = typeof v === 'number' ? v : Number(v)
  return v == null || v === '' || !Number.isFinite(n) ? null : n
}
/** Where a need was recorded, if the phone that recorded it had a GPS fix. */
export function fixOf(r: SetuRecord): Fix | null {
  const lat = num(r, 'lat')
  const lng = num(r, 'lng')
  if (lat === null || lng === null || (lat === 0 && lng === 0) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng, acc: num(r, 'acc') ?? 0, at: r.at }
}

const rad = (d: number) => (d * Math.PI) / 180
/** Metres between two points (haversine). */
export function metres(a: Fix, b: Fix): number {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h))
}
/** Compass bearing from a to b, in degrees clockwise from north. */
export function bearing(a: Fix, b: Fix): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat))
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng))
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}
const POINTS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west']
export const compass = (deg: number) => POINTS[Math.round(deg / 45) % 8]
export const distance = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`)

/** "1.2 km north-east of you", or nothing when either position is missing. */
export function fromHere(here: Fix | null, there: Fix | null): string {
  if (!here || !there) return ''
  const m = metres(here, there)
  if (m < Math.max(30, here.acc, there.acc)) return 'right here'
  return `${distance(m)} ${compass(bearing(here, there))} of you`
}

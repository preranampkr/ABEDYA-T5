// One-time OpenStreetMap import for NIRIKSHA place matching (Phase 2).
//
// Downloads, for the Udupi district bounding box only, from the public Overpass API:
//   - waterways: rivers and named canals/streams, as simplified lines;
//   - bridges: road and footway bridges, as their centre point;
//   - named places: settlements and landmarks people mention in reports.
// Writes data/osm/udupi.json, which a migration loads as reference data. Nothing about the
// project or its users is sent: the request is the bounding box and the tags below.
//
// Data (c) OpenStreetMap contributors, available under the Open Database License (ODbL):
// https://www.openstreetmap.org/copyright
//
// Usage: node scripts/osm-import.mjs            (download and write)
//        node scripts/osm-import.mjs --from raw.json   (rebuild from a saved Overpass response)
import fs from 'node:fs'
import path from 'node:path'

export const BBOX = { south: 13.0, west: 74.55, north: 13.95, east: 75.2 } // Udupi district, with a margin
const OVERPASS = 'https://overpass-api.de/api/interpreter'
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', 'data', 'osm', 'udupi.json')

const b = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`
export const QUERY = `[out:json][timeout:180];
(
  way["waterway"="river"](${b});
  way["waterway"~"^(canal|stream)$"]["name"](${b});
)->.water;
.water out geom;
(
  way["bridge"="yes"]["highway"](${b});
  way["man_made"="bridge"](${b});
)->.bridges;
.bridges out center tags;
(
  node["place"~"^(town|village|hamlet|suburb|neighbourhood|locality)$"]["name"](${b});
  nwr["amenity"~"^(place_of_worship|school|hospital|clinic|marketplace|bus_station)$"]["name"](${b});
  nwr["man_made"~"^(water_tower|water_tank)$"]["name"](${b});
)->.places;
.places out center tags;`

const r5 = (x) => Math.round(x * 1e5) / 1e5

/** Perpendicular distance in metres from p to segment ab, on a local flat projection. */
function segDistM(p, a, c) {
  const k = Math.cos((p[0] * Math.PI) / 180) * 111320
  const [px, py, ax, ay, cx, cy] = [p[1] * k, p[0] * 110540, a[1] * k, a[0] * 110540, c[1] * k, c[0] * 110540]
  const dx = cx - ax, dy = cy - ay
  const len = dx * dx + dy * dy
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/** Douglas-Peucker simplification with a tolerance in metres. Points are [lat, lon]. */
export function simplify(points, tolM = 15) {
  if (points.length < 3) return points
  let max = 0, idx = 0
  for (let i = 1; i < points.length - 1; i += 1) {
    const d = segDistM(points[i], points[0], points.at(-1))
    if (d > max) { max = d; idx = i }
  }
  if (max <= tolM) return [points[0], points.at(-1)]
  return [...simplify(points.slice(0, idx + 1), tolM).slice(0, -1), ...simplify(points.slice(idx), tolM)]
}

const PLACE_KIND = (t) =>
  t.place ? (['town', 'village', 'hamlet', 'suburb', 'neighbourhood', 'locality'].includes(t.place) ? 'settlement' : null)
    : t.amenity === 'place_of_worship' ? 'worship'
    : t.amenity === 'school' ? 'school'
    : ['hospital', 'clinic'].includes(t.amenity) ? 'health'
    : t.amenity === 'marketplace' ? 'market'
    : t.amenity === 'bus_station' ? 'bus_station'
    : t.man_made ? 'water_tank' : null

export function build(raw, downloadedAt) {
  const waterways = []
  const bridges = []
  const places = []
  const seen = new Set()
  for (const e of raw.elements ?? []) {
    const t = e.tags ?? {}
    const key = `${e.type}/${e.id}`
    if (seen.has(key)) continue
    seen.add(key)
    if (t.waterway && e.geometry?.length >= 2) {
      const line = simplify(e.geometry.map((g) => [r5(g.lat), r5(g.lon)]))
      waterways.push({ id: key, kind: t.waterway, name: t.name ?? null, nameKn: t['name:kn'] ?? null, line })
    } else if (t.bridge === 'yes' || t.man_made === 'bridge') {
      const c = e.center ?? (e.lat != null ? { lat: e.lat, lon: e.lon } : null)
      if (c) bridges.push({ id: key, name: t.name ?? null, highway: t.highway ?? null, point: [r5(c.lat), r5(c.lon)] })
    } else if (t.name) {
      const kind = PLACE_KIND(t)
      const c = e.center ?? (e.lat != null ? { lat: e.lat, lon: e.lon } : null)
      if (kind && c) places.push({ id: key, kind, name: t.name, nameKn: t['name:kn'] ?? null, point: [r5(c.lat), r5(c.lon)] })
    }
  }
  const byId = (a, c) => a.id.localeCompare(c.id)
  return {
    attribution: 'Data (c) OpenStreetMap contributors, ODbL 1.0. https://www.openstreetmap.org/copyright',
    source: 'Overpass API (overpass-api.de)',
    downloadedAt,
    osmBase: raw.osm3s?.timestamp_osm_base ?? null,
    bbox: BBOX,
    simplifyToleranceM: 15,
    waterways: waterways.sort(byId),
    bridges: bridges.sort(byId),
    places: places.sort(byId),
  }
}

async function main() {
  const fromIdx = process.argv.indexOf('--from')
  let raw
  if (fromIdx > 0) raw = JSON.parse(fs.readFileSync(process.argv[fromIdx + 1], 'utf8'))
  else {
    const res = await fetch(OVERPASS, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'osm-import-script/1.0' },
      body: 'data=' + encodeURIComponent(QUERY),
    })
    if (!res.ok) throw new Error(`Overpass returned ${res.status}: ${(await res.text()).slice(0, 300)}`)
    raw = await res.json()
  }
  const data = build(raw, new Date().toISOString())
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, JSON.stringify(data) + '\n')
  console.log(`wrote ${OUT}: ${data.waterways.length} waterways (${data.waterways.reduce((n, w) => n + w.line.length, 0)} points), ` +
    `${data.bridges.length} bridges, ${data.places.length} places; OSM base ${data.osmBase}`)
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch((e) => { console.error(e.message); process.exit(1) })
}

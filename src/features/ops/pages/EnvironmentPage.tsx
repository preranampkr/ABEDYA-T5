import { useMemo } from 'react'
import { CircleMarker, MapContainer, Rectangle, TileLayer, Tooltip, ZoomControl } from 'react-leaflet'
import { useOps } from '../OpsContext'
import { inScope } from '../model'
import { buildEnvironment, kindLabel, type PlaceConditions } from '../environment'
import { ActionStatusTag, Age, Kpi, Notice, Panel, SimTag } from '../ui'

const STATE_CLASS: Record<string, string> = {
  available: 'ops-tag ops-tag-ok', stale: 'ops-tag ops-tag-warn', unavailable: 'ops-tag ops-tag-bad',
  requires_credentials: 'ops-tag', not_implemented: 'ops-tag',
}
const STATE_LABEL: Record<string, string> = {
  available: 'Available', stale: 'Stale', unavailable: 'Unavailable', requires_credentials: 'Needs free login', not_implemented: 'Not available',
}
// Colour by modelled 24 h rain; shape and text carry the same information.
const rainColour = (mm: number | null, stale: boolean) =>
  stale || mm === null ? '#6e7b73' : mm >= 115 ? '#ff7b7b' : mm >= 65 ? '#f5b754' : mm >= 15 ? '#9fe3c0' : '#4f6b5e'

/**
 * Environmental intelligence: free, openly licensed data, each item labelled as observed, model
 * estimate, forecast or satellite pass, with its source, time and confidence. Context only:
 * nothing here dispatches, publishes or changes a report.
 */
export default function EnvironmentPage() {
  const { snapshot, scope, now, loadedAt, errors } = useOps()
  const loading = loadedAt === null
  const rows = useMemo(() => (snapshot.environment ?? []).filter((r) => inScope(!!r.simulation_run_id, scope)), [snapshot.environment, scope])
  const risks = useMemo(() => (snapshot.risks ?? []).filter((r) => inScope(!!r.simulation_run_id, scope)), [snapshot.risks, scope])
  const env = useMemo(() => buildEnvironment(rows, risks, snapshot.envSources ?? [], now), [rows, risks, snapshot.envSources, now])
  const advisories = (snapshot.actions ?? []).filter((a) => a.action_type === 'sandesh.rain_advisory' && inScope(a.simulated, scope)).slice(0, 10)
  const missing = errors.environment ?? errors.envSources ?? null
  const freshPlaces = env.places.filter((p) => p.model && !p.stale)
  const worstSource = env.sources.find((s) => s.state === 'unavailable' || s.state === 'stale')

  return (
    <div className="ops-page" data-agent="NIRIKSHA">
      <header className="ops-page-head">
        <div>
          <p className="ops-eyebrow">Environment · NIRIKSHA</p>
          <h1>Environmental intelligence</h1>
          <p>Rainfall, river and satellite information from free, openly licensed sources, each labelled as observed, model estimate,
            forecast or satellite pass. It is context for people and agents: heavy rain is never treated as a flood, and nothing here
            dispatches, publishes or changes a report.</p>
        </div>
      </header>

      {missing && <Notice tone="warn">Environmental data could not be loaded ({missing}). Dispatch and reports are not affected.</Notice>}
      {worstSource && <Notice tone="warn">{worstSource.label}: {worstSource.warning}</Notice>}
      <Notice tone="warn">No free, openly licensed live weather radar for India was found, so there is no radar layer. Sentinel-1 is a radar
        satellite that passes every few days; it is not weather radar.</Notice>

      <div className="ops-kpis">
        <Kpi label="Heaviest modelled rain, 24 h" value={env.heaviest ? `${env.heaviest.rain24h ?? 0} mm` : '—'} hint={env.heaviest ? `${env.heaviest.place} · model estimate, not measured` : 'No fresh model data'}
          tone={(env.heaviest?.rain24h ?? 0) >= 65 ? 'warn' : 'neutral'} />
        <Kpi label="Places with fresh data" value={loading ? '…' : `${freshPlaces.length} / ${env.places.length}`} tone={freshPlaces.length ? 'good' : 'warn'} />
        <Kpi label="Observed measurements" value={env.observed.length} hint="No free feed configured provides ground observations yet" />
        <Kpi label="Latest satellite pass" value={env.passes[0] ? <Age at={env.passes[0].source_time} /> : '—'} hint={env.passes[0] ? String(env.passes[0].metrics.mission) : 'None recorded'} />
        <Kpi label="Last update" value={env.lastUpdate ? <Age at={env.lastUpdate} /> : '—'} tone={env.lastUpdate && now - Date.parse(env.lastUpdate) < 3 * 3600_000 ? 'good' : 'warn'} />
      </div>

      <div className="ops-grid ops-grid-map">
        <Panel title="Rainfall by place" subtitle="Last 24 h is a model estimate (Open-Meteo), not a measurement. The next 24 h is a forecast."
          loading={loading} empty={env.places.length === 0} emptyText="No rainfall data yet. The worker records it when it runs.">
          <table className="ops-table">
            <thead><tr><th>Place</th><th>Last 24 h (model)</th><th>Last hour</th><th>Next 24 h (forecast)</th><th>Indicator</th><th>Updated</th></tr></thead>
            <tbody>{env.places.map((p) => <PlaceRow key={p.key} p={p} />)}</tbody>
          </table>
        </Panel>
        <Panel title="Map" subtitle="Circles: modelled rain (grey when stale). Squares: river points. Outlines: satellite pass footprints.">
          <div className="sit-map" style={{ height: 440 }}>
            <MapContainer center={[13.5, 74.85]} zoom={9} zoomControl={false} scrollWheelZoom style={{ height: '100%', width: '100%' }}>
              <ZoomControl position="topright" />
              <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
              {env.passes.slice(0, 3).filter((s) => s.area?.bbox?.length === 4).map((s) => (
                <Rectangle key={s.id} bounds={[[s.area!.bbox![1], s.area!.bbox![0]], [s.area!.bbox![3], s.area!.bbox![2]]]} interactive={false}
                  pathOptions={{ color: '#9fe3c0', weight: 1, dashArray: '3 6', fillOpacity: 0.02 }} />
              ))}
              {env.places.map((p) => (
                <CircleMarker key={p.key} center={[p.latitude, p.longitude]} radius={7 + Math.min(10, (p.rain24h ?? 0) / 15)}
                  pathOptions={{ color: rainColour(p.rain24h, p.stale), weight: 2, fillOpacity: 0.35 }}>
                  <Tooltip>{p.place}: {p.rain24h ?? '?'} mm in 24 h (model estimate){p.forecast24h != null ? `; forecast ${p.forecast24h} mm next 24 h` : ''}{p.stale ? ' · STALE' : ''}</Tooltip>
                </CircleMarker>
              ))}
              {env.rivers.map((r) => (
                <Rectangle key={r.key} bounds={[[r.latitude - 0.012, r.longitude - 0.012], [r.latitude + 0.012, r.longitude + 0.012]]}
                  pathOptions={{ color: (r.ratio ?? 0) >= 2 ? '#f5b754' : '#7fd8a6', weight: 2, fillOpacity: 0.3 }}>
                  <Tooltip>{r.place}: {r.discharge ?? '?'} m³/s{r.ratio != null ? `, ${r.ratio}x 30-day median` : ''} (GloFAS model)</Tooltip>
                </Rectangle>
              ))}
            </MapContainer>
          </div>
        </Panel>
      </div>

      <div className="ops-grid ops-grid-2">
        <Panel title="Rivers" subtitle="GloFAS modelled discharge on a ~5 km grid; small coastal rivers may not be resolved." empty={env.rivers.length === 0} emptyText="No river data yet.">
          <table className="ops-table">
            <thead><tr><th>River point</th><th>Today (model)</th><th>30-day median</th><th>Peak next 7 days (forecast)</th></tr></thead>
            <tbody>{env.rivers.map((r) => (
              <tr key={r.key}><td>{r.place} <SimTag simulated={r.simulated} />{r.stale && <> <span className="ops-tag ops-tag-warn">stale</span></>}</td>
                <td>{r.discharge ?? '—'} m³/s{r.ratio != null && r.ratio >= 2 && <> <span className="ops-tag ops-tag-warn">{r.ratio}x</span></>}</td>
                <td>{r.median ?? '—'} m³/s</td><td>{r.peakNext7d ?? '—'} m³/s</td></tr>
            ))}</tbody>
          </table>
        </Panel>
        <Panel title="Satellite passes" subtitle="When Copernicus satellites last imaged the district. Flood mapping from these images is not implemented yet." empty={env.passes.length === 0} emptyText="No satellite pass recorded yet.">
          <ul className="ops-list ops-list-compact">
            {env.passes.slice(0, 8).map((s) => (
              <li key={s.id}>{String(s.metrics.mission)} · <Age at={s.source_time} />{typeof s.metrics.cloudCover === 'number' && ` · ${s.metrics.cloudCover}% cloud`}
                <p className="ops-muted">{String(s.metrics.sceneId)} · {String(s.metrics.note ?? '')}</p></li>
            ))}
          </ul>
        </Panel>
      </div>

      <div className="ops-grid ops-grid-2">
        <Panel title="Data sources" subtitle="Last check of each source by the worker" empty={env.sources.length === 0} emptyText="No source has been checked yet (the worker has not run the feeds).">
          <ul className="ops-list ops-list-compact">
            {env.sources.map((s) => (
              <li key={s.source_id}><span className={STATE_CLASS[s.state]}>{STATE_LABEL[s.state]}</span> {s.label}
                <p className="ops-muted">Checked <Age at={s.checked_at} />{s.latest_data_time && <> · newest data <Age at={s.latest_data_time} /></>}{s.licence && <> · {s.licence}</>}</p>
                {s.warning && <p className="ops-muted">{s.warning}</p>}</li>
            ))}
          </ul>
        </Panel>
        <Panel title="Rain advisories for review" subtitle="SANDESH drafts from model estimates. A person reviews them; nothing is published or sent." empty={advisories.length === 0} emptyText="No advisory drafts.">
          <ul className="ops-list ops-list-compact">
            {advisories.map((a) => (
              <li key={a.id}><ActionStatusTag status={a.status} /> <SimTag simulated={a.simulated} /> <Age at={a.created_at} />
                <p className="ops-muted">{String((a.args as Record<string, unknown>).body ?? '')}</p></li>
            ))}
          </ul>
        </Panel>
      </div>

      <p className="ops-muted">Sources: {env.attributions.length ? env.attributions.join(' · ') : 'none yet'} · Map © OpenStreetMap contributors.
        Kinds: {(['observed', 'model_estimate', 'forecast', 'satellite_pass'] as const).map(kindLabel).join(', ')}.</p>
    </div>
  )
}

function PlaceRow({ p }: { p: PlaceConditions }) {
  return (
    <tr>
      <td>{p.place} <SimTag simulated={p.simulated} />{p.stale && <> <span className="ops-tag ops-tag-warn">stale</span></>}</td>
      <td>{p.rain24h ?? '—'} mm</td>
      <td>{p.rainNow ?? '—'} mm</td>
      <td>{p.forecast24h ?? '—'} mm</td>
      <td>{p.indicator ? <span className={p.indicator.level === 'moderate' ? 'ops-tag ops-tag-warn' : 'ops-tag'}>{p.indicator.level} rain indicator</span> : <span className="ops-muted">none</span>}</td>
      <td>{p.model ? <Age at={p.model.source_time} /> : '—'}<br /><span className="ops-muted">confidence {p.model?.confidence ?? '—'}</span></td>
    </tr>
  )
}

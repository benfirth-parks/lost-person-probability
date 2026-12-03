import { useEffect, useMemo, useState } from 'react';
import { categories, LPB_CATEGORIES, LPB_TABLE, lookupBehaviour, PERCENTILES, terrains, type BehaviourTable } from '../../../packages/behaviour/src/index.ts';
import {
  applySegmentPoa,
  buildSearchMap,
  localFrame,
  DEFAULT_TRAIL_OPTIONS,
  GENERATOR_VERSION,
  parseTrailFile,
  searchMapFileName,
  validateSearchMapInput,
  type SearchMap,
  type SearchMapInput,
} from '../../../packages/caltopo-export/src/index.ts';
import { hashValue } from '../../../packages/domain/src/hash.ts';
import { formatLatLng, parseCoordinate } from '../../../packages/geospatial/src/coords.ts';
import { buildHeatSurface, describeSurface, EXERCISE_HEAT_WEIGHTS, poaInPolygons, withTrailLines, type HeatSurface, type TerrainGrid } from '../../../packages/heat-map/src/index.ts';
import type { IntakeFields, IntakeReader } from '../../../packages/intake/src/index.ts';
import { BehaviourTablePanel } from './BehaviourTablePanel.tsx';
import { Intake } from './Intake.tsx';
import { MapPreview } from './MapPreview.tsx';
import { insideCoverage, loadRidgeIndex, loadRidgePolygons, type RidgePolygons } from './ridges.ts';
import { gridSize, insideHeatCoverage, loadHeatIndex, loadTerrainGrid } from './heat.ts';
import { INITIAL_POD_STATE, SegmentPodPanel, segmentPodsFor, type PodState } from './SegmentPodPanel.tsx';

/**
 * Builds a CalTopo search map from incident details: range rings and dispersion
 * wedges looked up in a behaviour table for the subject category and terrain,
 * and first-cut segments. Everything runs in the browser; the only output is
 * the file the planner downloads.
 */

interface Row {
  percent: string;
  value: string;
}

const PERCENTS = PERCENTILES.map(String);
const emptyRows = (): Row[] => PERCENTS.map((percent) => ({ percent, value: '' }));
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));

interface FormState {
  label: string;
  coord: string;
  kind: 'IPP' | 'LKP' | 'PLS';
  bearing: string;
  category: string;
  terrain: string;
  /** Rings and angles typed by hand instead of looked up. */
  manual: boolean;
  rings: Row[];
  ringSource: string;
  dispersion: Row[];
  dispersionSource: string;
  /** "ridges" for terrain area segments, "0" for none, or "4"–"16" ring sectors. */
  sectors: string;
  /** Ring bands that get area segments, by the outer ring's percent. */
  segRings: string[];
  /** Trail corridor half-width (m), piece length (km) and the ring bands they cover. */
  trailWidth: string;
  trailPiece: string;
  trailRings: string[];
  /** Work out the probability heat map and each segment's share of it. */
  heat: boolean;
}

/** Trail lines read from the planner's file. Kept in memory only. */
interface TrailFile {
  name: string;
  lines: { lng: number; lat: number }[][];
  skipped: number;
}

const INITIAL: FormState = {
  label: '',
  coord: '',
  kind: 'IPP',
  bearing: '',
  category: '',
  terrain: 'temperate mountainous',
  manual: false,
  rings: emptyRows(),
  ringSource: '',
  dispersion: emptyRows(),
  dispersionSource: '',
  sectors: 'ridges',
  segRings: ['25', '50', '75'],
  trailWidth: String(DEFAULT_TRAIL_OPTIONS.halfWidthM),
  trailPiece: String(DEFAULT_TRAIL_OPTIONS.pieceLengthM / 1000),
  trailRings: ['25', '50', '75'],
  heat: true,
};

function toInput(f: FormState, table: BehaviourTable, trails: TrailFile | null, ridges: RidgePolygons | null = null): { input: SearchMapInput; notes: string[] } {
  const notes: string[] = [];
  const parsed = parseCoordinate(f.coord);
  const bearing = f.bearing.trim() === '' ? undefined : num(f.bearing);
  let rings: SearchMapInput['rings'] = [];
  let ringSource = '';
  let dispersion: NonNullable<SearchMapInput['dispersion']> = [];
  let dispersionSource = '';
  if (f.manual) {
    rings = f.rings.filter((r) => r.value.trim() !== '').map((r) => ({ percent: num(r.percent), distanceKm: num(r.value) }));
    ringSource = f.ringSource;
    dispersion = f.dispersion.filter((r) => r.value.trim() !== '').map((r) => ({ percent: num(r.percent), angleDeg: num(r.value) }));
    dispersionSource = f.dispersionSource;
  } else if (f.category && f.terrain) {
    const hit = lookupBehaviour(table, f.category, f.terrain);
    if (hit) {
      rings = PERCENTILES.map((p) => ({ percent: p, distanceKm: hit.entry.ringsKm[p] }));
      ringSource = hit.citation;
      if (hit.terrainFallback) notes.push(`No ${f.terrain} row for ${f.category}; using its "any" terrain row.`);
      if (hit.entry.dispersionDeg && bearing !== undefined) {
        dispersion = PERCENTILES.map((p) => ({ percent: p, angleDeg: hit.entry.dispersionDeg![p] }));
        dispersionSource = hit.citation;
      } else if (hit.entry.dispersionDeg) notes.push('Add a direction of travel to draw the dispersion wedges.');
      else notes.push('This table row has no dispersion angles, so no wedges are drawn.');
    }
  }
  return {
    notes,
    input: {
      label: f.label,
      planningPoint: { lat: parsed.ok ? parsed.lat : NaN, lng: parsed.ok ? parsed.lng : NaN, kind: f.kind },
      travelBearingDeg: bearing,
      subjectCategory: f.category || undefined,
      rings,
      ringSource,
      dispersion,
      dispersionSource,
      segments: f.sectors === '0' || f.sectors === 'ridges' ? undefined : { sectors: Number(f.sectors), inRings: f.segRings.map(num) },
      areas: f.sectors === 'ridges' && ridges ? { polygons: ridges.polygons, inRings: f.segRings.map(num), source: ridges.source } : undefined,
      trails: trails?.lines.length
        ? { lines: trails.lines, halfWidthM: num(f.trailWidth), pieceLengthM: num(f.trailPiece) * 1000, inRings: f.trailRings.map(num) }
        : undefined,
    },
  };
}

function RowsTable({ rows, onChange, unit, label }: { rows: Row[]; onChange: (rows: Row[]) => void; unit: string; label: string }) {
  return (
    <table className="num sm-rows">
      <thead>
        <tr><th scope="col">Percent of finds</th><th scope="col">{label} ({unit})</th></tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={r.percent}>
            <th scope="row">{r.percent}%</th>
            <td>
              <input
                inputMode="decimal"
                aria-label={`${label} for ${r.percent}%`}
                value={r.value}
                onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Tick boxes for the ring bands a kind of segment covers. A band is named by its outer ring. */
function RingBands({ id, chosen, onChange, disabled }: { id: string; chosen: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  return (
    <fieldset className="sm-bands" id={id} disabled={disabled}>
      <legend>In ring bands</legend>
      {PERCENTS.map((p, i) => (
        <label key={p} className="sm-check">
          <input
            type="checkbox"
            checked={chosen.includes(p)}
            onChange={(e) => onChange(e.target.checked ? PERCENTS.filter((q) => q === p || chosen.includes(q)) : chosen.filter((q) => q !== p))}
          />
          {i === 0 ? `0 to ${p}%` : `${PERCENTS[i - 1]} to ${p}%`}
        </label>
      ))}
    </fieldset>
  );
}

/** The looked-up rings and angles, read-only, with where they came from. */
function LookedUp({ input }: { input: SearchMapInput }) {
  const angle = (p: number) => input.dispersion?.find((d) => d.percent === p)?.angleDeg;
  return (
    <>
      <table className="num sm-rows">
        <thead>
          <tr><th scope="col">Percent of finds</th><th scope="col">Ring (km)</th><th scope="col">Dispersion (°)</th></tr>
        </thead>
        <tbody>
          {input.rings.map((r) => (
            <tr key={r.percent}>
              <th scope="row">{r.percent}%</th>
              <td>{r.distanceKm}</td>
              <td>{angle(r.percent) ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="cap">{input.ringSource}</p>
    </>
  );
}

export function SearchMapPage({ readers }: { readers?: IntakeReader[] } = {}) {
  const [f, setF] = useState<FormState>(INITIAL);
  const [table, setTable] = useState<BehaviourTable>(LPB_TABLE);
  const [trails, setTrails] = useState<TrailFile | null>(null);
  const [trailProblem, setTrailProblem] = useState('');
  const [podState, setPodState] = useState<PodState>(INITIAL_POD_STATE);
  const [ridges, setRidges] = useState<RidgePolygons | null>(null);
  const [ridgeNote, setRidgeNote] = useState('');
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((cur) => ({ ...cur, [k]: v }));
  const coord = useMemo(() => (f.coord.trim() ? parseCoordinate(f.coord) : null), [f.coord]);
  // Where to load ridge segments for: the planning point and the outermost ticked ring.
  const ridgeNeed = useMemo(() => {
    if (f.sectors !== 'ridges') return null;
    const pre = toInput(f, table, trails).input;
    const outer = Math.max(0, ...pre.rings.filter((r) => f.segRings.includes(String(r.percent))).map((r) => r.distanceKm * 1000));
    const { lat, lng } = pre.planningPoint;
    return outer > 0 && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng, radiusM: outer } : null;
  }, [f, table, trails]);
  const ridgeKey = ridgeNeed && `${ridgeNeed.lat},${ridgeNeed.lng},${ridgeNeed.radiusM}`;
  useEffect(() => {
    setRidges(null);
    if (!ridgeNeed) {
      setRidgeNote(f.sectors === 'ridges' ? 'Enter the planning point and rings, and tick a band, to load the ridge segments.' : '');
      return;
    }
    let live = true;
    setRidgeNote('Loading ridge segments…');
    (async () => {
      try {
        const index = await loadRidgeIndex();
        if (!insideCoverage(index, ridgeNeed.lat, ridgeNeed.lng)) throw new Error('the planning point is outside the mountain parks the ridge data covers; choose ring sectors instead');
        const r = await loadRidgePolygons(index, ridgeNeed.lat, ridgeNeed.lng, ridgeNeed.radiusM);
        if (!live) return;
        setRidges(r);
        setRidgeNote('');
      } catch (e) {
        if (live) setRidgeNote(`No ridge segments: ${(e as Error).message}.`);
      }
    })();
    return () => {
      live = false;
    };
  }, [ridgeKey, f.sectors]);
  const { input: baseInput, notes } = useMemo(() => toInput(f, table, trails, ridges), [f, table, trails, ridges]);
  // Segment names come from the map without PODs; PODs never change which segments exist.
  const segmentNames = useMemo(() => {
    if (validateSearchMapInput(baseInput).length) return [];
    return buildSearchMap(baseInput).features.filter((x) => x.properties.class === 'Assignment').map((x) => String(x.properties.title));
  }, [baseInput]);
  const input = useMemo<SearchMapInput>(() => {
    const p = segmentPodsFor(podState, segmentNames);
    return p ? { ...baseInput, segmentPods: p.pods, segmentPodSource: p.source } : baseInput;
  }, [baseInput, podState, segmentNames]);
  const errors = useMemo(() => {
    const e = validateSearchMapInput(input);
    if (!f.manual && !input.rings.length)
      e.unshift(
        f.category && f.terrain
          ? `${table.name} has no ${f.terrain} figures for ${f.category}. Load them from the book under "Load rows from a source", or enter values by hand`
          : 'choose a subject category and terrain to look up the rings',
      );
    return e.filter((x) => !(x.startsWith('ring source') && !f.manual && !input.rings.length));
  }, [input, f.manual, f.category, f.terrain, table.name]);
  const plainMap = useMemo(() => (errors.length ? null : buildSearchMap(input)), [errors, input]);

  // Heat map: terrain classes around the planning point out to the last ring, loaded from this site.
  const heatNeed = useMemo(() => {
    if (!f.heat || !input.rings.length) return null;
    const { lat, lng } = input.planningPoint;
    const radiusM = Math.max(...input.rings.map((r) => r.distanceKm * 1000));
    return Number.isFinite(lat) && Number.isFinite(lng) && radiusM > 0 && radiusM <= 60_000 ? { lat, lng, radiusM } : null;
  }, [f.heat, input.rings, input.planningPoint.lat, input.planningPoint.lng]);
  const heatKey = heatNeed && `${heatNeed.lat},${heatNeed.lng},${heatNeed.radiusM}`;
  const [terrain, setTerrain] = useState<{ key: string; grid: TerrainGrid; source: string } | null>(null);
  const [heatNote, setHeatNote] = useState('');
  useEffect(() => {
    if (!heatNeed) {
      setHeatNote('');
      return;
    }
    let live = true;
    setHeatNote('Loading terrain for the heat map…');
    (async () => {
      const index = await loadHeatIndex();
      if (!index) throw new Error('terrain for the heat map is not available on this site');
      if (!insideHeatCoverage(index, heatNeed.lat, heatNeed.lng)) throw new Error('the planning point is outside the mountain parks the terrain covers; rings and dispersion only');
      const grid = await loadTerrainGrid(index, heatNeed.lat, heatNeed.lng, heatNeed.radiusM);
      if (!live) return;
      setTerrain({ key: heatKey!, grid, source: `${index.source}. ${index.method} (${index.version})` });
      setHeatNote('');
    })().catch((e) => {
      if (!live) return;
      // Without terrain tiles the heat map still shows the rings and dispersion: a grid with no terrain data.
      const { n, resM } = gridSize(heatNeed.radiusM);
      setTerrain({ key: heatKey!, grid: { n, resM, cls: new Uint8Array(n * n), known: new Uint8Array(n * n) }, source: 'none (no terrain data loaded)' });
      setHeatNote(`Heat map without terrain: ${(e as Error).message}.`);
    });
    return () => {
      live = false;
    };
  }, [heatKey]);
  const surface = useMemo<HeatSurface | null>(() => {
    if (!f.heat || !terrain || terrain.key !== heatKey) return null;
    const frame = localFrame(input.planningPoint);
    const grid = trails?.lines.length ? withTrailLines(terrain.grid, trails.lines.map((l) => l.map(frame.toXY))) : terrain.grid;
    try {
      return buildHeatSurface({ rings: input.rings, dispersion: input.dispersion, bearingDeg: input.travelBearingDeg, grid, weights: EXERCISE_HEAT_WEIGHTS });
    } catch {
      return null;
    }
  }, [f.heat, terrain, heatKey, trails, input.rings, input.dispersion, input.travelBearingDeg, input.planningPoint.lat, input.planningPoint.lng]);
  // Each segment's share of the heat map, written into the file as its title and fill colour.
  const segmentPoa = useMemo(() => {
    if (!plainMap || !surface) return null;
    const frame = localFrame(input.planningPoint);
    const segs = plainMap.features.filter((x) => x.properties.class === 'Assignment' && x.geometry?.type === 'Polygon');
    const polys = segs.map((x) => (x.geometry as { coordinates: number[][][] }).coordinates.map((r) => r.map((c) => frame.toXY({ lng: c[0]!, lat: c[1]! }))));
    const shares = poaInPolygons(surface, polys);
    const ringArea = (r: { x: number; y: number }[]) => Math.abs(r.reduce((a, p, i) => (i ? a + r[i - 1]!.x * p.y - p.x * r[i - 1]!.y : a), 0)) / 2;
    const out: Record<string, { poa: number; areaKm2: number }> = {};
    segs.forEach((x, i) => {
      const areaM2 = polys[i]!.reduce((a, r, k) => a + (k ? -1 : 1) * ringArea(r), 0);
      out[x.id] = { poa: shares[i]!, areaKm2: areaM2 / 1e6 };
    });
    return out;
  }, [plainMap, surface]);
  const map = useMemo(() => {
    if (!plainMap || !surface || !segmentPoa || !terrain) return plainMap;
    const hash = hashValue({ pp: input.planningPoint, rings: input.rings, dispersion: input.dispersion, bearing: input.travelBearingDeg, weights: EXERCISE_HEAT_WEIGHTS, terrain: terrain.source, trails: trails?.lines.length ?? 0 }).slice(0, 16);
    return applySegmentPoa(plainMap, segmentPoa, describeSurface(surface, EXERCISE_HEAT_WEIGHTS, terrain.source, hash));
  }, [plainMap, surface, segmentPoa, terrain]);
  const counts = map && {
    rings: map.features.filter((x) => x.geometry?.type === 'LineString').length,
    wedges: map.features.filter((x) => x.geometry?.type === 'Polygon' && x.properties.class === 'Shape').length,
    segments: map.features.filter((x) => x.properties.class === 'Assignment' && !String(x.properties.title).startsWith('T-')).length,
    trails: map.features.filter((x) => x.properties.class === 'Assignment' && String(x.properties.title).startsWith('T-')).length,
  };

  async function readTrails(file: File | undefined) {
    if (!file) return;
    try {
      const r = parseTrailFile(await file.text());
      if (!r.lines.length) throw new Error('no trail lines found in the file');
      setTrails({ name: file.name, ...r });
      setTrailProblem('');
    } catch (e) {
      setTrails(null);
      setTrailProblem(`${file.name}: ${(e as Error).message}`);
    }
  }
  const withFigures = categories(table);
  // The book's full category list stays visible, so a missing category reads as "no figures yet" rather than as absent.
  const cats = [...new Set([...withFigures, ...(table === LPB_TABLE ? LPB_CATEGORIES : [])])];
  const terrs = terrains(table, f.category || undefined).filter((t) => t !== 'any');

  function applyIntake(x: IntakeFields) {
    setF((cur) => ({
      ...cur,
      coord: x.lat !== undefined && x.lng !== undefined ? formatLatLng(x.lat, x.lng) : cur.coord,
      kind: x.pointKind ?? cur.kind,
      bearing: x.travelBearingDeg !== undefined ? String(x.travelBearingDeg) : cur.bearing,
      category: x.subjectCategory && cats.includes(x.subjectCategory) ? x.subjectCategory : cur.category,
      // The reader says mountainous or flat; take the table's first terrain with that word (temperate before dry).
      terrain: (x.terrain && terrains(table).find((t) => t === x.terrain || t.endsWith(` ${x.terrain}`))) || cur.terrain,
    }));
  }

  function switchToManual() {
    // Start the hand-entry rows from what was looked up, so the planner edits rather than retypes.
    setF((cur) => ({
      ...cur,
      manual: true,
      rings: PERCENTS.map((p) => ({ percent: p, value: String(input.rings.find((r) => String(r.percent) === p)?.distanceKm ?? '') })),
      ringSource: input.ringSource,
      dispersion: PERCENTS.map((p) => ({ percent: p, value: String(input.dispersion?.find((r) => String(r.percent) === p)?.angleDeg ?? '') })),
      dispersionSource: input.dispersionSource ?? '',
    }));
  }

  function download() {
    if (!map) return;
    const blob = new Blob([JSON.stringify(map)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = searchMapFileName(input);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }

  return (
    <section className="page">
      <h2>Search map for CalTopo</h2>
      <p className="lede">
        Builds range rings, dispersion wedges and first-cut segments in the BYK template folders, as a file to import into CalTopo. Rings and angles come from the behaviour
        table for the subject category and terrain: the distances within which 25, 50, 75 and 95% of past subjects in that category were found. They are
        not detection probabilities. It runs in this browser and sends nothing anywhere.
      </p>
      <div className="sm-grid">
        <div className="sm-form">
          <Intake onUse={applyIntake} readers={readers} />

          <h3>2 · Planning point</h3>
          <label className="field" htmlFor="sm-coord">Coordinates (paste decimal degrees, degrees and minutes, or UTM)
            <input id="sm-coord" value={f.coord} placeholder="51.2034, -115.6120  or  11U 594123 5677123" autoComplete="off" spellCheck={false} onChange={(e) => set('coord', e.target.value)} />
          </label>
          {coord && (
            <p className={`cap ${coord.ok ? '' : 'sm-doc-bad'}`} aria-live="polite">
              {coord.ok ? <>Read as <b className="mono">{formatLatLng(coord.lat, coord.lng)}</b> ({coord.format}). {coord.warnings.join(' ')}</> : <>Could not read: {coord.error}.</>}
            </p>
          )}
          <div className="sm-row">
            <label className="field" htmlFor="sm-kind">Point
              <select id="sm-kind" value={f.kind} onChange={(e) => set('kind', e.target.value as FormState['kind'])}>
                <option>IPP</option>
                <option>LKP</option>
                <option>PLS</option>
              </select>
            </label>
            <label className="field" htmlFor="sm-label">Case label (place and date, no names)
              <input id="sm-label" value={f.label} maxLength={40} placeholder="e.g. Aurora Lake 2026-07-18" onChange={(e) => set('label', e.target.value)} />
            </label>
          </div>

          <h3>3 · Subject</h3>
          <div className="sm-row">
            <label className="field" htmlFor="sm-cat">Subject category
              <select id="sm-cat" value={f.category} onChange={(e) => set('category', e.target.value)}>
                <option value="">Choose</option>
                {cats.map((c) => <option key={c} value={c}>{c}{withFigures.includes(c) ? '' : ' (no figures loaded)'}</option>)}
              </select>
            </label>
            <label className="field" htmlFor="sm-terrain">Terrain
              <select id="sm-terrain" value={f.terrain} onChange={(e) => set('terrain', e.target.value)}>
                <option value="">Choose</option>
                {[...new Set([...terrs, ...(f.terrain ? [f.terrain] : [])])].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <label className="field" htmlFor="sm-bearing">Direction of travel (° true)
              <input id="sm-bearing" inputMode="decimal" value={f.bearing} placeholder="blank if unknown" onChange={(e) => set('bearing', e.target.value)} />
            </label>
          </div>

          <h3>4 · Rings and dispersion</h3>
          <BehaviourTablePanel table={table} onChange={setTable} />
          {f.manual ? (
            <>
              <RowsTable rows={f.rings} onChange={(r) => set('rings', r)} unit="km" label="Distance" />
              <label className="field" htmlFor="sm-rsrc">Source of these distances
                <input id="sm-rsrc" value={f.ringSource} onChange={(e) => set('ringSource', e.target.value)} />
              </label>
              <RowsTable rows={f.dispersion} onChange={(r) => set('dispersion', r)} unit="°" label="Angle" />
              <label className="field" htmlFor="sm-dsrc">Source of these angles
                <input id="sm-dsrc" value={f.dispersionSource} onChange={(e) => set('dispersionSource', e.target.value)} />
              </label>
              <button type="button" className="link" onClick={() => set('manual', false)}>Use the behaviour table again</button>
            </>
          ) : (
            <>
              {input.rings.length > 0 && <LookedUp input={input} />}
              <button type="button" className="link" onClick={switchToManual}>Enter values by hand instead</button>
            </>
          )}
          {notes.map((n) => <p key={n} className="cap">{n}</p>)}

          <h3>5 · Unassigned segments</h3>
          <div className="sm-row">
            <label className="field" htmlFor="sm-sectors">Area segments
              <select id="sm-sectors" value={f.sectors} onChange={(e) => set('sectors', e.target.value)}>
                <option value="ridges">Ridges and creeks</option>
                <option value="0">None</option>
                <option value="4">4 ring sectors</option>
                <option value="8">8 ring sectors</option>
                <option value="12">12 ring sectors</option>
                <option value="16">16 ring sectors</option>
              </select>
            </label>
          </div>
          <RingBands id="sm-seg-rings" chosen={f.segRings} onChange={(v) => set('segRings', v)} disabled={f.sectors === '0'} />
          {f.sectors === 'ridges' ? (
            <>
              <p className="cap">
                Areas A-1, A-2 and so on follow ridges, creeks and lakes, worked out from NRCan elevation data, and are cut only at the edges of the bands you tick. Nearest the planning
                point comes first. The terrain data is part of this site and is read here; the planning point is not sent anywhere. Covers the Rocky Mountain parks and Kananaskis.
              </p>
              {ridgeNote && <p className="cap" role="status">{ridgeNote}</p>}
            </>
          ) : (
            <p className="cap">Segments are ring bands cut into equal sectors around the planning point, in the bands you tick. They are a starting grid: adjust them to trails, drainages and ridges in CalTopo before assigning.</p>
          )}

          <h3>Trail segments</h3>
          <label className="field" htmlFor="sm-trails">Trails file (GPX, or GeoJSON such as a CalTopo export of the trail lines)
            <input id="sm-trails" type="file" accept=".gpx,.json,.geojson,application/gpx+xml,application/geo+json,application/json" onChange={(e) => readTrails(e.target.files?.[0])} />
          </label>
          {trails && (
            <p className="cap">
              {trails.name}: {trails.lines.length} {trails.lines.length === 1 ? 'line' : 'lines'}{trails.skipped ? `, ${trails.skipped} other features skipped` : ''}.{' '}
              <button type="button" className="link" onClick={() => setTrails(null)}>Remove</button>
            </p>
          )}
          {trailProblem && <p className="sm-doc-bad" role="alert">{trailProblem}</p>}
          <div className="sm-row">
            <label className="field" htmlFor="sm-trail-width">Metres either side
              <input id="sm-trail-width" inputMode="numeric" value={f.trailWidth} onChange={(e) => set('trailWidth', e.target.value)} />
            </label>
            <label className="field" htmlFor="sm-trail-piece">Piece length (km)
              <input id="sm-trail-piece" inputMode="decimal" value={f.trailPiece} onChange={(e) => set('trailPiece', e.target.value)} />
            </label>
          </div>
          <RingBands id="sm-trail-rings" chosen={f.trailRings} onChange={(v) => set('trailRings', v)} />
          <p className="cap">Trail inside the ticked ring bands becomes corridor segments T-1, T-2 and so on, cut into pieces of about equal length. Trails drawn in several parts are joined end to end first. The file is read in this browser and goes nowhere else.</p>

          <h3>Probability heat map</h3>
          <label className="sm-check">
            <input type="checkbox" checked={f.heat} onChange={(e) => set('heat', e.target.checked)} /> Show where the subject is most likely to be, and each segment's share
          </label>
          <p className="cap">
            Each ring band keeps its share from the table (25, 25, 25 and 20%), split by the dispersion angles when there is a direction of travel. Terrain then moves probability around
            inside each band: fences (cliffs, rivers and lakes) cut what lies behind them unless it can be walked round, and the ground just in front of a fence, near trails, roads and creeks
            and on ridges gains. Segment titles get their share (e.g. A-4 18%) and the fill colour shows share per km². What lies past the last ring stays outside.
          </p>
          <p className="sm-exercise">The terrain weights are EXERCISE values, not research data. Rings and dispersion come from the table above.</p>
          {heatNote && <p className="cap" role="status">{heatNote}</p>}

          <SegmentPodPanel state={podState} onChange={setPodState} names={segmentNames} />
        </div>

        <div className="sm-out">
          {map && counts ? (
            <>
              <MapPreview map={map} input={input} heat={surface} segmentPoa={segmentPoa} />
              <p className="meta">{counts.rings} rings · {counts.wedges} wedges · {counts.segments} segments{counts.trails ? ` · ${counts.trails} trail segments` : ''} · {GENERATOR_VERSION}</p>
              {table.kind === 'exercise' && !f.manual && <p className="sm-exercise">Exercise values. Load a behaviour table from a real source before using these rings for anything but training.</p>}
              <button className="primary" onClick={download}>Download CalTopo file</button>
              <p className="cap">In CalTopo, use Import on the map and choose this file. Every feature carries a title only, with no notes. The training mode is in the file name, and the sources are recorded in the file outside the map features.</p>
            </>
          ) : (
            <div className="sm-todo" aria-live="polite">
              <b>To build the file:</b>
              <ul>{errors.map((e) => <li key={e}>{e.charAt(0).toUpperCase() + e.slice(1)}.</li>)}</ul>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * Probability-of-area heat map around a planning point, for building segments.
 *
 * Transparent baseline (no fitted or black-box model):
 *
 * 1. Distance. Each ring band holds the share of past finds the behaviour table
 *    gives it (25, 25, 25 and 20% for 25/50/75/95% rings). What lies beyond the
 *    last ring (5% for a 95% ring) is reported as outside, never dropped.
 * 2. Direction. When a direction of travel and dispersion angles are given, each
 *    band's share is split the same way across the dispersion wedges (25% inside
 *    the 25% angle, and so on, the rest outside the widest wedge). Distance and
 *    direction are treated as independent: an assumption, not a finding.
 * 3. Terrain. Each cell's share is multiplied by terrain weights (fences cut it,
 *    reflectors raise it), then every ring band is scaled back to its table share.
 *    Terrain moves probability around inside a band and never between bands, so
 *    the heat map always agrees with the rings.
 *
 * The terrain weights are EXERCISE values (training choices, not research data)
 * until a sourced table replaces them.
 *
 * Grid: n × n square cells of `resM` metres centred on the planning point, row 0
 * at the north edge. Cell (r, c) has its centre at
 * x = (c + 0.5 − n/2)·resM east, y = (n/2 − r − 0.5)·resM north.
 *
 * Pure functions: inputs are never changed.
 */
export const HEAT_VERSION = 'heat-map@0.1.0';

/** Terrain class bits, as written by scripts/terrain/build_heat_tiles.py. */
export const BITS = { cliff: 1, river: 2, lake: 4, creek: 8, ridge: 16, steep: 32, trail: 64, road: 128 } as const;
export const FENCE_BITS = BITS.cliff | BITS.river | BITS.lake;

export interface TerrainGrid {
  n: number;
  resM: number;
  /** One byte per cell of BITS. */
  cls: Uint8Array;
  /** 1 where terrain data exists, 0 where it does not (those cells get weight 1). */
  known: Uint8Array;
}

export interface HeatWeights {
  /** 'exercise' until a sourced table is loaded. */
  kind: 'exercise' | 'sourced';
  source: string;
  /** Multiplier per fence that must be crossed to reach a cell (walking round is allowed). */
  fencePass: number;
  /** People stop or turn at a fence: cells this close to one get fenceEdgeW. */
  fenceEdgeM: number;
  fenceEdgeW: number;
  trailM: number;
  trailW: number;
  roadM: number;
  roadW: number;
  creekM: number;
  creekW: number;
  ridgeW: number;
  steepW: number;
  /** Lakes are not land search area. */
  lakeW: number;
}

export const EXERCISE_HEAT_WEIGHTS: HeatWeights = {
  kind: 'exercise',
  source: 'EXERCISE VALUES: round numbers chosen for training (2026-12-03), not research data. Replace with a sourced table (e.g. Koester track offset and find feature tables) before any real use.',
  fencePass: 0.3,
  fenceEdgeM: 90,
  fenceEdgeW: 1.5,
  trailM: 60,
  trailW: 2,
  roadM: 60,
  roadW: 1.5,
  creekM: 60,
  creekW: 1.5,
  ridgeW: 1.3,
  steepW: 0.6,
  lakeW: 0,
};

export interface HeatInput {
  rings: readonly { percent: number; distanceKm: number }[];
  dispersion?: readonly { percent: number; angleDeg: number }[];
  bearingDeg?: number;
  grid: TerrainGrid;
  weights: HeatWeights;
}

export interface HeatSurface {
  version: string;
  n: number;
  resM: number;
  /** Share of all probability in each cell (0 beyond the last ring). */
  poa: Float64Array;
  /** Share beyond the last ring. */
  outside: number;
  /** Per ring band, innermost first: its table share and the constant its weighted cells were scaled by. */
  bands: { innerM: number; outerM: number; share: number; normalisation: number }[];
  /** True when the direction split was used. */
  directional: boolean;
  /** Cells with no terrain data inside the last ring, as a share of those cells. */
  unknownShare: number;
}

const MAX_CROSS = 3;

/** Cell centre offsets (m) from the planning point. */
export const cellX = (n: number, resM: number, c: number) => (c + 0.5 - n / 2) * resM;
export const cellY = (n: number, resM: number, r: number) => (n / 2 - r - 0.5) * resM;

/** Shares between successive percents, e.g. 25/50/75/95 → [0.25, 0.25, 0.25, 0.20]. */
export function bandShares(percents: readonly number[]): number[] {
  return percents.map((p, i) => (p - (i ? percents[i - 1]! : 0)) / 100);
}

/**
 * Distance to the nearest set cell, in metres, by a two-pass 3-4 chamfer (within
 * about 8% of the straight-line distance). Unset everywhere gives Infinity.
 */
export function distanceTo(mask: Uint8Array, n: number, resM: number): Float64Array {
  const INF = 1e18;
  const d = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) d[i] = mask[i] ? 0 : INF;
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const i = r * n + c;
      let v = d[i]!;
      if (c > 0) v = Math.min(v, d[i - 1]! + 3);
      if (r > 0) {
        v = Math.min(v, d[i - n]! + 3);
        if (c > 0) v = Math.min(v, d[i - n - 1]! + 4);
        if (c < n - 1) v = Math.min(v, d[i - n + 1]! + 4);
      }
      d[i] = v;
    }
  for (let r = n - 1; r >= 0; r--)
    for (let c = n - 1; c >= 0; c--) {
      const i = r * n + c;
      let v = d[i]!;
      if (c < n - 1) v = Math.min(v, d[i + 1]! + 3);
      if (r < n - 1) {
        v = Math.min(v, d[i + n]! + 3);
        if (c < n - 1) v = Math.min(v, d[i + n + 1]! + 4);
        if (c > 0) v = Math.min(v, d[i + n - 1]! + 4);
      }
      d[i] = v;
    }
  for (let i = 0; i < n * n; i++) d[i] = d[i]! >= INF ? Infinity : (d[i]! / 3) * resM;
  return d;
}

/**
 * How many fences must be crossed to reach each cell from the planning point,
 * going round them where the land allows (0 to MAX_CROSS). Fences are thickened
 * by one cell so nothing slips through diagonally; the land between them is cut
 * into 4-connected pieces, and two pieces count as neighbours when a fence up to
 * about 240 m thick separates them.
 */
export function fenceCrossings(grid: TerrainGrid): Uint8Array {
  const { n, cls, known } = grid;
  const N = n * n;
  const fence = new Uint8Array(N);
  for (let i = 0; i < N; i++) fence[i] = known[i] && cls[i]! & FENCE_BITS ? 1 : 0;
  const wall = new Uint8Array(N);
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      if (!fence[r * n + c]) continue;
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr >= 0 && rr < n && cc >= 0 && cc < n) wall[rr * n + cc] = 1;
        }
    }
  // Label the land pieces.
  const label = new Int32Array(N);
  const queue = new Int32Array(N);
  let count = 0;
  for (let s = 0; s < N; s++) {
    if (wall[s] || label[s]) continue;
    count++;
    let head = 0;
    let tail = 0;
    queue[tail++] = s;
    label[s] = count;
    while (head < tail) {
      const i = queue[head++]!;
      const r = (i / n) | 0;
      const c = i - r * n;
      const nb = [c > 0 ? i - 1 : -1, c < n - 1 ? i + 1 : -1, r > 0 ? i - n : -1, r < n - 1 ? i + n : -1];
      for (const j of nb) {
        if (j >= 0 && !wall[j] && !label[j]) {
          label[j] = count;
          queue[tail++] = j;
        }
      }
    }
  }
  // Grow the labels into the walls, so pieces either side of a wall meet.
  const grown = Int32Array.from(label);
  const steps = Math.max(1, Math.ceil(240 / grid.resM));
  for (let k = 0; k < steps; k++) {
    const prev = Int32Array.from(grown);
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) {
        const i = r * n + c;
        if (prev[i]) continue;
        let best = 0;
        for (let dr = -1; dr <= 1; dr++)
          for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr;
            const cc = c + dc;
            if (rr >= 0 && rr < n && cc >= 0 && cc < n) best = Math.max(best, prev[rr * n + cc]!);
          }
        grown[i] = best;
      }
  }
  const adj: Set<number>[] = Array.from({ length: count + 1 }, () => new Set<number>());
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const a = grown[r * n + c]!;
      if (!a) continue;
      const right = c < n - 1 ? grown[r * n + c + 1]! : 0;
      const down = r < n - 1 ? grown[(r + 1) * n + c]! : 0;
      if (right && right !== a) adj[a]!.add(right), adj[right]!.add(a);
      if (down && down !== a) adj[a]!.add(down), adj[down]!.add(a);
    }
  // The planning point's piece: the cell it is in, or the nearest labelled cell.
  const mid = Math.floor(n / 2);
  let start = 0;
  for (let rad = 0; rad < n && !start; rad++)
    for (let dr = -rad; dr <= rad && !start; dr++)
      for (let dc = -rad; dc <= rad && !start; dc++) {
        const rr = mid + dr;
        const cc = mid + dc;
        if (rr >= 0 && rr < n && cc >= 0 && cc < n && label[rr * n + cc]) start = label[rr * n + cc]!;
      }
  const hops = new Int32Array(count + 1).fill(MAX_CROSS);
  if (start) {
    hops[start] = 0;
    const q = [start];
    while (q.length) {
      const u = q.shift()!;
      if (hops[u]! >= MAX_CROSS) continue;
      for (const v of adj[u]!) {
        if (hops[v]! > hops[u]! + 1) {
          hops[v] = hops[u]! + 1;
          q.push(v);
        }
      }
    }
  }
  const out = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const l = label[i] || grown[i]!;
    out[i] = l ? hops[l]! : MAX_CROSS;
  }
  return out;
}

/** Terrain weight per cell: the product of every fence and reflector multiplier that applies. */
export function terrainWeights(grid: TerrainGrid, w: HeatWeights): Float64Array {
  const { n, resM, cls, known } = grid;
  const N = n * n;
  const bit = (b: number) => {
    const m = new Uint8Array(N);
    for (let i = 0; i < N; i++) m[i] = known[i] && cls[i]! & b ? 1 : 0;
    return m;
  };
  const dTrail = distanceTo(bit(BITS.trail), n, resM);
  const dRoad = distanceTo(bit(BITS.road), n, resM);
  const dCreek = distanceTo(bit(BITS.creek), n, resM);
  const dFence = distanceTo(bit(FENCE_BITS), n, resM);
  const cross = fenceCrossings(grid);
  const out = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    if (!known[i]) {
      out[i] = 1;
      continue;
    }
    const k = cls[i]!;
    let v = w.fencePass ** cross[i]!;
    if (!(k & FENCE_BITS) && dFence[i]! <= w.fenceEdgeM) v *= w.fenceEdgeW;
    if (dTrail[i]! <= w.trailM) v *= w.trailW;
    if (dRoad[i]! <= w.roadM) v *= w.roadW;
    if (!(k & BITS.river) && dCreek[i]! <= w.creekM) v *= w.creekW;
    if (k & BITS.ridge) v *= w.ridgeW;
    if (k & BITS.steep) v *= w.steepW;
    if (k & BITS.lake) v *= w.lakeW;
    out[i] = v;
  }
  return out;
}

/** Problems with the input; empty when a surface can be built. */
export function validateHeatInput(input: HeatInput): string[] {
  const errs: string[] = [];
  const { rings, dispersion, grid } = input;
  if (!rings.length) errs.push('heat map needs range rings');
  rings.forEach((r, i) => {
    const p = rings[i - 1];
    if (!(r.percent > 0 && r.percent <= 100 && r.distanceKm > 0)) errs.push(`ring ${i + 1} is not usable`);
    if (p && !(r.percent > p.percent && r.distanceKm > p.distanceKm)) errs.push('rings must increase');
  });
  if (dispersion?.length) {
    if (!(input.bearingDeg !== undefined && input.bearingDeg >= 0 && input.bearingDeg < 360)) errs.push('dispersion needs a direction of travel');
    dispersion.forEach((d, i) => {
      const p = dispersion[i - 1];
      if (!(d.angleDeg > 0 && d.angleDeg <= 360 && d.percent > 0 && d.percent <= 100)) errs.push(`dispersion ${i + 1} is not usable`);
      if (p && !(d.percent > p.percent && d.angleDeg >= p.angleDeg)) errs.push('dispersion must increase');
    });
  }
  if (!(grid.n > 0 && grid.resM > 0 && grid.cls.length === grid.n * grid.n && grid.known.length === grid.n * grid.n)) errs.push('terrain grid is malformed');
  else if (grid.n * grid.resM < 2 * rings[rings.length - 1]!.distanceKm * 1000 - grid.resM) errs.push('terrain grid does not reach the last ring');
  return errs;
}

/** Builds the probability surface. Throws with the problems if the input is not usable. */
export function buildHeatSurface(input: HeatInput): HeatSurface {
  const errs = validateHeatInput(input);
  if (errs.length) throw new Error(errs.join('; '));
  const { rings, grid, weights } = input;
  const { n, resM } = grid;
  const N = n * n;
  const radii = rings.map((r) => r.distanceKm * 1000);
  const shares = bandShares(rings.map((r) => r.percent));
  const outside = 1 - rings[rings.length - 1]!.percent / 100;
  const disp = input.dispersion?.length ? input.dispersion : null;
  const halfAngles = disp ? disp.map((d) => d.angleDeg / 2) : [];
  const dShares = disp ? [...bandShares(disp.map((d) => d.percent)), 1 - disp[disp.length - 1]!.percent / 100] : [1];
  const nDir = dShares.length;
  const nBand = radii.length;
  // Which band and direction class each cell is in (band nBand = beyond the last ring).
  const band = new Uint8Array(N);
  const dir = new Uint8Array(N);
  const combo = new Float64Array(nBand * nDir);
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const i = r * n + c;
      const x = cellX(n, resM, c);
      const y = cellY(n, resM, r);
      const d = Math.hypot(x, y);
      let b = 0;
      while (b < nBand && d > radii[b]!) b++;
      band[i] = b;
      let a = 0;
      if (disp) {
        const th = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
        const off = Math.abs(((th - input.bearingDeg! + 540) % 360) - 180);
        while (a < halfAngles.length && off > halfAngles[a]!) a++;
      }
      dir[i] = a;
      if (b < nBand) combo[b * nDir + a]! += 1;
    }
  // Base share: band share × direction share, spread evenly over the cells of that pairing.
  // A pairing with no cells (a very thin wedge near the point) passes its share to the rest of the band.
  const base = new Float64Array(N);
  const w = terrainWeights(grid, weights);
  const poa = new Float64Array(N);
  const bandsOut: HeatSurface['bands'] = [];
  let atPoint = 0;
  for (let b = 0; b < nBand; b++) {
    let present = 0;
    for (let a = 0; a < nDir; a++) if (combo[b * nDir + a]! > 0) present += dShares[a]!;
    let sumBW = 0;
    let sumB = 0;
    for (let i = 0; i < N; i++) {
      if (band[i] !== b) continue;
      const k = combo[b * nDir + dir[i]!]!;
      base[i] = present > 0 ? (shares[b]! * dShares[dir[i]!]!) / present / k : 0;
      sumB += base[i]!;
      sumBW += base[i]! * w[i]!;
    }
    // Scale the band back to its share. If terrain zeroed the whole band (all lake), keep the base.
    const useW = sumBW > 0;
    const norm = useW ? shares[b]! / sumBW : sumB > 0 ? shares[b]! / sumB : 0;
    let placed = 0;
    for (let i = 0; i < N; i++) {
      if (band[i] !== b) continue;
      poa[i] = base[i]! * (useW ? w[i]! : 1) * norm;
      placed += poa[i]!;
    }
    if (placed === 0) atPoint += shares[b]!; // band thinner than a cell: keep its share at the point
    bandsOut.push({ innerM: b ? radii[b - 1]! : 0, outerM: radii[b]!, share: shares[b]!, normalisation: norm });
  }
  poa[Math.floor(n / 2) * n + Math.floor(n / 2)]! += atPoint;
  let inside = 0;
  let unknown = 0;
  for (let i = 0; i < N; i++) {
    if (band[i]! < nBand) {
      inside++;
      if (!grid.known[i]) unknown++;
    }
  }
  return { version: HEAT_VERSION, n, resM, poa, outside, bands: bandsOut, directional: !!disp, unknownShare: inside ? unknown / inside : 0 };
}

type XY = { x: number; y: number };

/**
 * Share of probability inside each polygon (rings in metres east/north of the
 * planning point, outer first then holes; even-odd), summed over the cells whose
 * centres fall inside. Polygons that overlap each count the shared cells.
 */
export function poaInPolygons(surface: HeatSurface, polygons: readonly (readonly (readonly XY[])[])[]): number[] {
  const { n, resM, poa } = surface;
  return polygons.map((rings) => {
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const ring of rings)
      for (const p of ring) {
        y0 = Math.min(y0, p.y);
        y1 = Math.max(y1, p.y);
      }
    const rTop = Math.max(0, Math.floor(n / 2 - y1 / resM - 0.5));
    const rBot = Math.min(n - 1, Math.ceil(n / 2 - y0 / resM - 0.5));
    let sum = 0;
    for (let r = rTop; r <= rBot; r++) {
      const y = cellY(n, resM, r);
      const xs: number[] = [];
      for (const ring of rings)
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k]!;
          const b = ring[(k + 1) % ring.length]!;
          if (a.y > y !== b.y > y) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil(xs[k]! / resM + n / 2 - 0.5));
        const c1 = Math.min(n - 1, Math.floor(xs[k + 1]! / resM + n / 2 - 0.5));
        for (let c = c0; c <= c1; c++) sum += poa[r * n + c]!;
      }
    }
    return sum;
  });
}

/** Sets the trail bit along lines (metres east/north of the planning point). Returns a new grid. */
export function withTrailLines(grid: TerrainGrid, lines: readonly (readonly XY[])[]): TerrainGrid {
  const { n, resM } = grid;
  const cls = Uint8Array.from(grid.cls);
  const known = Uint8Array.from(grid.known);
  for (const line of lines)
    for (let k = 1; k < line.length; k++) {
      const a = line[k - 1]!;
      const b = line[k]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (resM / 2)));
      for (let s = 0; s <= steps; s++) {
        const x = a.x + ((b.x - a.x) * s) / steps;
        const y = a.y + ((b.y - a.y) * s) / steps;
        const c = Math.floor(x / resM + n / 2);
        const r = Math.floor(n / 2 - y / resM);
        if (r >= 0 && r < n && c >= 0 && c < n) {
          cls[r * n + c]! |= BITS.trail;
          known[r * n + c] = 1;
        }
      }
    }
  return { ...grid, cls, known };
}

/** One line for the file's provenance: method, weights, band normalisation constants and outside share. */
export function describeSurface(s: HeatSurface, w: HeatWeights, terrainSource: string, inputHash: string): string {
  const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
  const ws = `trail ×${w.trailW} within ${w.trailM} m, road ×${w.roadW} within ${w.roadM} m, creek ×${w.creekW} within ${w.creekM} m, ridge ×${w.ridgeW}, steep ×${w.steepW}, ×${w.fencePass} per fence crossed, ×${w.fenceEdgeW} within ${w.fenceEdgeM} m in front of a fence, lakes ×${w.lakeW}`;
  return [
    `Segment POA (${s.version}): ring-band shares${s.directional ? ' split by dispersion angle' : ''}, then terrain weights, each band scaled back to its share.`,
    `Terrain weights (${w.kind === 'exercise' ? 'EXERCISE values, not research data' : 'sourced'}): ${ws}. ${w.source}`,
    `Terrain: ${terrainSource}.`,
    `Band normalisation constants: ${s.bands.map((b) => b.normalisation.toPrecision(6)).join(', ')}.`,
    `Outside the last ring: ${pct(s.outside)}.`,
    s.unknownShare > 0 ? `No terrain data for ${pct(s.unknownShare)} of the area (weight 1 there).` : '',
    `Grid ${s.n}×${s.n} at ${s.resM.toFixed(1)} m. Input hash ${inputHash}. Trail segment shares overlap the area segments they cross.`,
  ]
    .filter(Boolean)
    .join(' ');
}

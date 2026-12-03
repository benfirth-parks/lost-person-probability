import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  bandShares,
  BITS,
  buildHeatSurface,
  distanceTo,
  EXERCISE_HEAT_WEIGHTS,
  fenceCrossings,
  poaInPolygons,
  terrainWeights,
  validateHeatInput,
  withTrailLines,
  type HeatWeights,
  type TerrainGrid,
} from '../src/heat.ts';

const blank = (n: number, resM: number): TerrainGrid => ({ n, resM, cls: new Uint8Array(n * n), known: new Uint8Array(n * n) });
/** Weights with every multiplier 1, so a test can switch on one at a time. */
const NEUTRAL: HeatWeights = { ...EXERCISE_HEAT_WEIGHTS, fencePass: 1, fenceEdgeW: 1, trailW: 1, roadW: 1, creekW: 1, ridgeW: 1, steepW: 1, lakeW: 1 };

// 4 × 4 cells of 100 m: centres at ±50 and ±150 m. The 4 middle cells (70.7 m out) are inside a
// 100 m ring; the 12 others (158 and 212 m out) are between 100 and 300 m.
const RINGS = [
  { percent: 50, distanceKm: 0.1 },
  { percent: 90, distanceKm: 0.22 },
];

describe('bandShares', () => {
  it('gives the share between successive rings', () => {
    expect(bandShares([25, 50, 75, 95]).map((v) => +v.toFixed(12))).toEqual([0.25, 0.25, 0.25, 0.2]);
  });
});

describe('buildHeatSurface', () => {
  it('with no terrain and no direction: 0.5 / 4 = 0.125 in each middle cell, 0.4 / 12 in each outer cell, 0.1 outside', () => {
    const s = buildHeatSurface({ rings: RINGS, grid: blank(4, 100), weights: EXERCISE_HEAT_WEIGHTS });
    const mid = [5, 6, 9, 10];
    for (let i = 0; i < 16; i++) expect(s.poa[i]).toBeCloseTo(mid.includes(i) ? 0.125 : 0.4 / 12, 12);
    expect(s.outside).toBeCloseTo(0.1, 12);
    expect(s.bands.map((b) => +b.normalisation.toFixed(12))).toEqual([0.5 / 0.5, 0.4 / 0.4]);
    expect(s.unknownShare).toBe(1);
  });

  it('a trail cell weighted ×2 takes 2/13 of its band: 0.4·2/13 there, 0.4/13 in the other 11, band still 0.4', () => {
    const g = blank(4, 100);
    g.cls[0] = BITS.trail; // north-west corner, an outer cell
    g.known[0] = 1;
    const s = buildHeatSurface({ rings: RINGS, grid: g, weights: { ...NEUTRAL, trailW: 2, trailM: 60 } });
    expect(s.poa[0]).toBeCloseTo((0.4 * 2) / 13, 12);
    expect(s.poa[3]).toBeCloseTo(0.4 / 13, 12);
    expect(s.poa[5]).toBeCloseTo(0.125, 12); // other band unchanged
    expect(s.bands[1]!.normalisation).toBeCloseTo(0.4 / ((0.4 / 12) * 13), 12);
  });

  it('splits a band by dispersion: 50% inside a 100° wedge to the north, 50% outside', () => {
    // One band 0–220 m, 100%. Bearing 0, the 50% angle 100° → cells within 50° of north.
    const g = blank(4, 100);
    const s = buildHeatSurface({ rings: [{ percent: 100, distanceKm: 0.22 }], dispersion: [{ percent: 50, angleDeg: 100 }], bearingDeg: 0, grid: g, weights: NEUTRAL });
    // Off north: row 0 cells at 45°, 18.4°, 18.4°, 45°; row 1 middle cells at 45° (outer ones 71.6°); rows 2–3 south of the point.
    // Six cells share 0.5; the other ten share 0.5.
    const inside = [1, 2, 5, 6, 0, 3];
    for (let i = 0; i < 16; i++) expect(s.poa[i]).toBeCloseTo(inside.includes(i) ? 0.5 / 6 : 0.5 / 10, 12);
    expect(s.directional).toBe(true);
  });

  it('keeps a band share when terrain would zero it (a band all lake)', () => {
    const g = blank(4, 100);
    g.cls.fill(BITS.lake);
    g.known.fill(1);
    const s = buildHeatSurface({ rings: RINGS, grid: g, weights: { ...NEUTRAL, lakeW: 0 } });
    expect(s.poa.reduce((a, b) => a + b, 0)).toBeCloseTo(0.9, 12);
  });

  it('refuses a grid that does not reach the last ring', () => {
    expect(validateHeatInput({ rings: [{ percent: 95, distanceKm: 1 }], grid: blank(4, 100), weights: NEUTRAL })).toContain('terrain grid does not reach the last ring');
  });

  it('sums to the inside share, keeps every band share, never goes negative and does not change its inputs (property)', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 144, maxLength: 144 }),
        fc.uint8Array({ minLength: 144, maxLength: 144 }),
        fc.tuple(fc.double({ min: 10, max: 60, noNaN: true }), fc.double({ min: 1, max: 30, noNaN: true }), fc.double({ min: 1, max: 30, noNaN: true }), fc.double({ min: 1, max: 20, noNaN: true })),
        fc.option(fc.integer({ min: 0, max: 359 })),
        (cls, knownRaw, [a, b, c, d], bearing) => {
          const known = knownRaw.map((v) => v & 1);
          const grid: TerrainGrid = { n: 12, resM: 25, cls, known };
          const before = [Array.from(cls), Array.from(known)];
          const radii = [a, a + b, a + b + c, a + b + c + d];
          const rings = [25, 50, 75, 95].map((percent, i) => ({ percent, distanceKm: radii[i]! / 1000 }));
          const s = buildHeatSurface({
            rings,
            grid,
            weights: EXERCISE_HEAT_WEIGHTS,
            ...(bearing === null ? {} : { bearingDeg: bearing, dispersion: [25, 50, 75, 95].map((percent, i) => ({ percent, angleDeg: [10, 40, 90, 200][i]! })) }),
          });
          const total = s.poa.reduce((x, y) => x + y, 0);
          expect(Math.abs(total + s.outside - 1)).toBeLessThan(1e-10);
          expect(s.poa.every((v) => v >= 0)).toBe(true);
          // Each band holds its share (a band thinner than a cell keeps its share at the middle cell instead).
          const sums = [0, 0, 0, 0];
          for (let r = 0; r < 12; r++)
            for (let c2 = 0; c2 < 12; c2++) {
              const dist = Math.hypot((c2 + 0.5 - 6) * 25, (6 - r - 0.5) * 25);
              const k = radii.findIndex((R) => dist <= R);
              if (k >= 0) sums[k]! += s.poa[r * 12 + c2]!;
            }
          const thin = s.bands.filter((bd) => bd.normalisation === 0).length;
          if (!thin) sums.forEach((v, k) => expect(Math.abs(v - [0.25, 0.25, 0.25, 0.2][k]!)).toBeLessThan(1e-10));
          expect([Array.from(cls), Array.from(known)]).toEqual(before);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('fenceCrossings', () => {
  it('counts one crossing past a wall that runs edge to edge, and none where the wall can be walked round', () => {
    const n = 12;
    const g = blank(n, 30);
    g.known.fill(1);
    for (let r = 0; r < n; r++) g.cls[r * n + 9] = BITS.river; // column 9, top to bottom
    const x = fenceCrossings(g);
    expect(x[6 * n + 2]).toBe(0);
    expect(x[6 * n + 11]).toBe(1);
    // Same wall with a gap at the bottom: walk round it.
    const h = { ...g, cls: Uint8Array.from(g.cls) };
    for (let r = 9; r < n; r++) h.cls[r * n + 9] = 0;
    expect(fenceCrossings(h)[6 * n + 11]).toBe(0);
  });
});

describe('terrainWeights', () => {
  it('gives ×0.3 per crossing past a wall, ×0 on a lake, and 1 where nothing applies', () => {
    const n = 12;
    const g = blank(n, 30);
    g.known.fill(1);
    for (let r = 0; r < n; r++) g.cls[r * n + 9] = BITS.lake;
    const w = terrainWeights(g, { ...NEUTRAL, fencePass: 0.3, lakeW: 0 });
    expect(w[6 * n + 2]).toBe(1);
    expect(w[6 * n + 9]).toBe(0);
    expect(w[6 * n + 11]).toBeCloseTo(0.3, 12);
  });
});

describe('distanceTo', () => {
  it('is one cell to a side neighbour and 4/3 of a cell to a diagonal one (3-4 chamfer)', () => {
    const m = new Uint8Array(9);
    m[4] = 1;
    const d = distanceTo(m, 3, 30);
    expect(d[1]).toBeCloseTo(30, 9);
    expect(d[0]).toBeCloseTo(40, 9);
  });
});

describe('poaInPolygons', () => {
  it('the east half of the uniform 4 × 4 surface holds half of each band: 0.25 + 0.2 = 0.45', () => {
    const s = buildHeatSurface({ rings: RINGS, grid: blank(4, 100), weights: NEUTRAL });
    const east = [[{ x: 0, y: -200 }, { x: 200, y: -200 }, { x: 200, y: 200 }, { x: 0, y: 200 }]];
    expect(poaInPolygons(s, [east])[0]).toBeCloseTo(0.45, 12);
  });
});

describe('withTrailLines', () => {
  it('marks the cells under a line and leaves the input grid alone', () => {
    const g = blank(4, 100);
    const t = withTrailLines(g, [[{ x: -190, y: 150 }, { x: 190, y: 150 }]]);
    expect([0, 1, 2, 3].every((i) => t.cls[i]! & BITS.trail)).toBe(true);
    expect(g.cls.every((v) => v === 0)).toBe(true);
  });
});

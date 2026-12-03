import { unzlibSync } from 'fflate';
import { localFrame } from '../../../packages/caltopo-export/src/index.ts';
import type { TerrainGrid } from '../../../packages/heat-map/src/index.ts';

/**
 * Terrain class tiles for the heat map, bundled with the site (built by
 * scripts/terrain/build_heat_tiles.py into public/terrain/heat/, not committed).
 * Tiles are fetched from this site only; the planning point never leaves the browser.
 */
export interface HeatIndex {
  version: string;
  source: string;
  method: string;
  bits: Record<string, number>;
  cells: number;
  tileLat: number;
  tileLng: number;
  south: number;
  west: number;
  regions: [number, number, number, number][];
  tiles: string[];
}

/** Most cells across the heat map grid; the cell size grows past this so it stays quick in the browser. */
export const MAX_CELLS = 1200;
export const MIN_RES_M = 20;

let indexPromise: Promise<HeatIndex | null> | null = null;
export function loadHeatIndex(base = import.meta.env.BASE_URL): Promise<HeatIndex | null> {
  indexPromise ??= fetch(`${base}terrain/heat/index.json`)
    .then((r) => (r.ok ? (r.json() as Promise<HeatIndex>) : null))
    .catch(() => null);
  return indexPromise;
}

const tileCache = new Map<string, Promise<Uint8Array | null>>();
function loadTile(key: string, base: string): Promise<Uint8Array | null> {
  let p = tileCache.get(key);
  if (!p) {
    p = fetch(`${base}terrain/heat/${key}.bin`)
      .then(async (r) => (r.ok ? unzlibSync(new Uint8Array(await r.arrayBuffer())) : null))
      .catch(() => null);
    tileCache.set(key, p);
  }
  return p;
}

/** Grid size for a heat map reaching `radiusM` from the planning point. */
export function gridSize(radiusM: number): { n: number; resM: number } {
  const resM = Math.max(MIN_RES_M, (2 * radiusM) / MAX_CELLS);
  let n = Math.ceil((2 * radiusM) / resM) + 2;
  if (n % 2) n++;
  return { n, resM };
}

/** The terrain classes resampled onto a square grid centred on the planning point (see packages/heat-map). */
export async function loadTerrainGrid(index: HeatIndex, lat: number, lng: number, radiusM: number, base = import.meta.env.BASE_URL): Promise<TerrainGrid> {
  const { n, resM } = gridSize(radiusM);
  const frame = localFrame({ lat, lng });
  const half = (n * resM) / 2;
  const sw = frame.toLngLat({ x: -half, y: -half });
  const ne = frame.toLngLat({ x: half, y: half });
  const have = new Set(index.tiles);
  const keys: string[] = [];
  for (let i = Math.floor((sw.lat - index.south) / index.tileLat); i <= Math.floor((ne.lat - index.south) / index.tileLat); i++)
    for (let j = Math.floor((sw.lng - index.west) / index.tileLng); j <= Math.floor((ne.lng - index.west) / index.tileLng); j++)
      if (have.has(`${i}_${j}`)) keys.push(`${i}_${j}`);
  const tiles = new Map<string, Uint8Array>();
  await Promise.all(
    keys.map(async (k) => {
      const t = await loadTile(k, base);
      if (t && t.length === index.cells * index.cells) tiles.set(k, t);
    }),
  );
  const cls = new Uint8Array(n * n);
  const known = new Uint8Array(n * n);
  const C = index.cells;
  const dLat = index.tileLat / C;
  const dLng = index.tileLng / C;
  for (let r = 0; r < n; r++) {
    const y = half - (r + 0.5) * resM;
    for (let c = 0; c < n; c++) {
      const p = frame.toLngLat({ x: (c + 0.5) * resM - half, y });
      const i = Math.floor((p.lat - index.south) / index.tileLat);
      const j = Math.floor((p.lng - index.west) / index.tileLng);
      const t = tiles.get(`${i}_${j}`);
      if (!t) continue;
      const north = index.south + (i + 1) * index.tileLat;
      const west = index.west + j * index.tileLng;
      const tr = Math.min(C - 1, Math.max(0, Math.floor((north - p.lat) / dLat)));
      const tc = Math.min(C - 1, Math.max(0, Math.floor((p.lng - west) / dLng)));
      cls[r * n + c] = t[tr * C + tc]!;
      known[r * n + c] = 1;
    }
  }
  return { n, resM, cls, known };
}

export const insideHeatCoverage = (index: HeatIndex, lat: number, lng: number) => index.regions.some(([s, w, n, e]) => lat >= s && lat <= n && lng >= w && lng <= e);

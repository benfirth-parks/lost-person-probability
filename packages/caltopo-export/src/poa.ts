import type { CaltopoFeature, SearchMap } from './search-map.ts';

/**
 * Writes each segment's probability of area (POA) into the CalTopo file without
 * any description notes: the share goes in the title ("A-4 18%") and the fill
 * colour shows POA per km² on a rainbow scale (red = most probability for the area, violet = least). The method
 * line goes into the file's provenance, outside the map features.
 *
 * Colour classes are display choices, not data: they split segments by their
 * POA per km² as a fraction of the densest segment's.
 */
export const POA_CLASSES = [
  { atLeast: 0.5, fill: '#FF0000', label: 'half the densest or more' },
  { atLeast: 0.25, fill: '#FF8C00', label: 'a quarter to a half' },
  { atLeast: 0.1, fill: '#FFEB00', label: 'a tenth to a quarter' },
  { atLeast: 0.03, fill: '#28C83C', label: '3% to a tenth' },
  { atLeast: 0.01, fill: '#1E5AFF', label: '1% to 3%' },
  { atLeast: 0, fill: '#6E28C8', label: 'under 1% of the densest' },
] as const;

/** "18%", "5.9%", "0.4%", "<0.1%". */
export function formatPoa(share: number): string {
  const pct = share * 100;
  if (pct >= 9.95) return `${Math.round(pct)}%`;
  if (pct >= 0.05) return `${Number(pct.toFixed(1))}%`;
  return '<0.1%';
}

export interface SegmentPoa {
  /** Share of all probability (0–1). */
  poa: number;
  areaKm2: number;
}

export function poaFill(density: number, maxDensity: number): string {
  const f = maxDensity > 0 ? density / maxDensity : 0;
  return POA_CLASSES.find((c) => f >= c.atLeast)!.fill;
}

/** A new map with POA in the titles and fills of the listed segments (by feature id). The input map is not changed. */
export function applySegmentPoa(map: SearchMap, byId: Readonly<Record<string, SegmentPoa>>, provenanceLine: string): SearchMap {
  const dens = (s: SegmentPoa) => (s.areaKm2 > 0 ? s.poa / s.areaKm2 : 0);
  const segs = map.features.filter((f) => f.properties.class === 'Assignment' && byId[f.id]);
  const maxD = Math.max(0, ...segs.map((f) => dens(byId[f.id]!)));
  const features = map.features.map((f): CaltopoFeature => {
    const s = byId[f.id];
    if (!s || f.properties.class !== 'Assignment') return f;
    const name = String(f.properties.letter ?? f.properties.title);
    return { ...f, properties: { ...f.properties, title: `${name} ${formatPoa(s.poa)}`, fill: poaFill(dens(s), maxD), 'fill-opacity': 0.35 } };
  });
  return { ...map, metadata: { provenance: `${map.metadata.provenance} ${provenanceLine}`.trim() }, features };
}

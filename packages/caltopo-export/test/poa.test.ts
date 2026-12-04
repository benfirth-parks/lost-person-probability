import { describe, expect, it } from 'vitest';
import { applySegmentPoa, formatPoa, poaFill } from '../src/poa.ts';
import type { SearchMap } from '../src/search-map.ts';

const MAP: SearchMap = {
  type: 'FeatureCollection',
  metadata: { provenance: 'Training.' },
  features: [
    { type: 'Feature', id: 'a1', geometry: null, properties: { class: 'Assignment', title: 'A-1', letter: 'A-1', fill: '#FF0000', 'fill-opacity': 0.05 } },
    { type: 'Feature', id: 'a2', geometry: null, properties: { class: 'Assignment', title: 'A-2', letter: 'A-2' } },
    { type: 'Feature', id: 'r', geometry: null, properties: { class: 'Shape', title: '25% 1 km' } },
  ],
};

describe('formatPoa', () => {
  it('rounds like the ring titles: whole percent from 10%, one decimal below, "<0.1%" for tiny shares', () => {
    expect([0.1785, 0.0593, 0.004, 0.0004, 0.09996].map(formatPoa)).toEqual(['18%', '5.9%', '0.4%', '<0.1%', '10%']);
  });
});

describe('poaFill', () => {
  it('classes by POA per km² against the densest segment', () => {
    expect(poaFill(10, 10)).toBe('#FF0000');
    expect(poaFill(3, 10)).toBe('#FF8C00');
    expect(poaFill(0.2, 10)).toBe('#1E5AFF');
    expect(poaFill(0.05, 10)).toBe('#6E28C8');
  });
});

describe('applySegmentPoa', () => {
  it('puts the share in the title and the fill colour, records the method, and leaves the input alone', () => {
    const before = JSON.stringify(MAP);
    // A-1: 0.30 over 1 km² = 0.30/km² (densest). A-2: 0.08 over 2 km² = 0.04/km², 0.13 of the densest → yellow.
    const out = applySegmentPoa(MAP, { a1: { poa: 0.3, areaKm2: 1 }, a2: { poa: 0.08, areaKm2: 2 }, r: { poa: 1, areaKm2: 1 } }, 'POA method.');
    expect(out.features[0]!.properties).toMatchObject({ title: 'A-1 30%', letter: 'A-1', fill: '#FF0000', 'fill-opacity': 0.35 });
    expect(out.features[1]!.properties).toMatchObject({ title: 'A-2 8%', fill: '#FFEB00' });
    expect(out.features[2]!.properties.title).toBe('25% 1 km');
    expect(out.metadata.provenance).toBe('Training. POA method.');
    expect(Object.values(out.features[0]!.properties)).not.toContain(undefined);
    expect(JSON.stringify(MAP)).toBe(before);
  });
});

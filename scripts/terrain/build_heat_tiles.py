"""Builds the terrain class tiles the search map heat map reads.

Each tile is a grid of one-byte cells; each bit says whether the cell is a
terrain fence or reflector (BITS below). The heat map weights in the browser
(packages/heat-map) decide what each bit does; this script only says where the
features are. Thresholds are EXERCISE choices (training values, not research
data) and are written into index.json.

Method (VERSION below), per region with a wide halo so river catchments are
mostly whole:
1. Mosaic the NRCan CDEM sheets into a UTM grid at RES metres.
2. Slope; cliff = slope >= CLIFF_DEG, steep = STEEP_DEG to CLIFF_DEG.
3. Fill sinks, D8 flow accumulation (pysheds). River = drains >= RIVER_KM2,
   creek = drains >= CREEK_KM2 (the same threshold the ridge segments use).
4. Ridge = at least RIDGE_TPI_M above the mean elevation within RIDGE_WIN_M
   and flatter than RIDGE_MAX_DEG.
5. CanVec 1:50 000 lakes (over 1 ha), trails and roads, from the Alberta tiles
   built for the project (terrain/tiles-ab-50k). The river bit is cleared
   within one cell of a road or trail, where bridges cross.
6. Sampled into geographic tiles on the same 0.2 x 0.3 degree grid as the ridge
   segments, CELLS x CELLS cells each, row 0 at the north edge, stored as
   zlib-compressed bytes (<tile>.bin).

Usage:
  python3 -I scripts/terrain/build_heat_tiles.py DEM_DIR CANVEC_DIR OUT_DIR [--regions 0,1,2]
DEM_DIR holds cdem_dem_<sheet>.tif files from
  https://ftp.maps.canada.ca/pub/nrcan_rncan/elevation/cdem_mnec/
"""
import argparse, json, math, os, sys, time, zlib

import numpy as np
if not hasattr(np, 'in1d'):
    np.in1d = np.isin  # pysheds still calls the old name
import pyproj
import rasterio
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import reproject, Resampling
from scipy.ndimage import uniform_filter, binary_dilation
from shapely.geometry import LineString, Polygon, box as sbox

VERSION = 'heat-terrain@0.1.0'
RES = 30.0
HALO_DEG = 0.3
CELLS = 667                       # ~33 m north-south, ~21-31 m east-west
TILE_LAT, TILE_LNG = 0.2, 0.3     # same grid as the ridge segments
SOUTH, WEST = 49.0, -119.4
REGIONS = [(49.0, -114.2, 49.2, -113.6), (50.4, -117.0, 52.2, -114.8), (52.2, -118.8, 53.4, -116.4)]
SOURCE = 'NRCan CDEM (Canadian Digital Elevation Model) and CanVec 1:50 000 (Alberta) lakes, trails and roads, Open Government Licence - Canada'

# EXERCISE thresholds: training choices, not research data.
CLIFF_DEG = 45.0
STEEP_DEG = 30.0
RIVER_KM2 = 50.0
CREEK_KM2 = 2.0
RIDGE_TPI_M = 40.0
RIDGE_WIN_M = 300.0
RIDGE_MAX_DEG = 35.0
LAKE_MIN_M2 = 10000.0

BITS = {'cliff': 1, 'river': 2, 'lake': 4, 'creek': 8, 'ridge': 16, 'steep': 32, 'trail': 64, 'road': 128}


def tiles_in(region):
    s, w, n, e = region
    out = []
    for i in range(int((s - SOUTH) / TILE_LAT + 1e-9), int(math.ceil((n - SOUTH) / TILE_LAT - 1e-9))):
        for j in range(int((w - WEST) / TILE_LNG + 1e-9), int(math.ceil((e - WEST) / TILE_LNG - 1e-9))):
            out.append((i, j))
    return out


def load_canvec(canvec_dir, s, w, n, e):
    idx = json.load(open(os.path.join(canvec_dir, 'index.json')))
    out = {'lake': [], 'trail': [], 'road': []}
    want = sbox(w, s, e, n)
    for name in os.listdir(canvec_dir):
        if not name.endswith('.json') or name == 'index.json':
            continue
        i, j = map(int, name[:-5].split('_'))
        ts, tw = idx['south'] + i * idx['tileLat'], idx['west'] + j * idx['tileLng']
        if not want.intersects(sbox(tw, ts, tw + idx['tileLng'], ts + idx['tileLat'])):
            continue
        d = json.load(open(os.path.join(canvec_dir, name)))
        for k in out:
            out[k] += d.get(k, [])
    return out


def build_region(r, dem_dir, canvec_dir, out_dir):
    t0 = time.time()
    s, w, n, e = r
    S, W, N, E = s - HALO_DEG, w - HALO_DEG, n + HALO_DEG, e + HALO_DEG
    zone = int((((w + e) / 2) + 180) // 6) + 1
    crs = f'EPSG:326{zone:02d}'
    fwd = pyproj.Transformer.from_crs('EPSG:4326', crs, always_xy=True)
    xs, ys = fwd.transform([W, E, W, E], [S, S, N, N])
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    nx, ny = int((x1 - x0) / RES) + 1, int((y1 - y0) / RES) + 1
    T = from_origin(x0, y1, RES, RES)
    dem = np.full((ny, nx), np.nan, dtype='float32')
    for f in sorted(os.listdir(dem_dir)):
        if not (f.startswith('cdem_dem_') and f.endswith('.tif')):
            continue
        with rasterio.open(os.path.join(dem_dir, f)) as src:
            b = src.bounds
            if b.right < W or b.left > E or b.top < S or b.bottom > N:
                continue
            tmp = np.full((ny, nx), np.nan, dtype='float32')
            reproject(rasterio.band(src, 1), tmp, src_nodata=src.nodata, dst_transform=T, dst_crs=crs, dst_nodata=np.nan, resampling=Resampling.bilinear)
            dem = np.where(np.isnan(dem), tmp, dem)
    nodata = np.isnan(dem)
    print(f'region {r}: {ny}x{nx} cells, {nodata.mean():.1%} no data', flush=True)
    demf = np.where(nodata, np.nanmin(dem) - 50, dem).astype('float64')  # no-data drains away, as the sea would

    gy, gx = np.gradient(demf, RES)
    slope = np.degrees(np.arctan(np.hypot(gx, gy)))
    k = int(RIDGE_WIN_M / RES) * 2 + 1
    tpi = demf - uniform_filter(demf, size=k)

    from pysheds.grid import Grid
    from pysheds.view import Raster, ViewFinder
    vf = ViewFinder(affine=T, shape=demf.shape, crs=pyproj.Proj(crs), nodata=np.nan)
    g = Grid(viewfinder=vf)
    fl = g.resolve_flats(g.fill_depressions(g.fill_pits(Raster(demf, viewfinder=vf))))
    acc = np.asarray(g.accumulation(g.flowdir(fl)), dtype='float64') * RES * RES / 1e6
    del fl
    print(f'  flow accumulation done {time.time() - t0:.0f}s', flush=True)

    cls = np.zeros((ny, nx), dtype=np.uint8)
    ok = ~nodata
    cls |= np.where(ok & (slope >= CLIFF_DEG), BITS['cliff'], 0).astype(np.uint8)
    cls |= np.where(ok & (slope >= STEEP_DEG) & (slope < CLIFF_DEG), BITS['steep'], 0).astype(np.uint8)
    cls |= np.where(ok & (acc >= RIVER_KM2), BITS['river'], 0).astype(np.uint8)
    cls |= np.where(ok & (acc >= CREEK_KM2), BITS['creek'], 0).astype(np.uint8)
    cls |= np.where(ok & (tpi >= RIDGE_TPI_M) & (slope < RIDGE_MAX_DEG), BITS['ridge'], 0).astype(np.uint8)
    del slope, tpi, acc, demf, dem

    cv = load_canvec(canvec_dir, S, W, N, E)
    inv = pyproj.Transformer.from_crs(crs, 'EPSG:4326', always_xy=True)
    written = []
    for (i, j) in tiles_in(r):
        ts, tw = SOUTH + i * TILE_LAT, WEST + j * TILE_LNG
        dlat, dlng = TILE_LAT / CELLS, TILE_LNG / CELLS
        lat = ts + TILE_LAT - dlat * (np.arange(CELLS) + 0.5)
        lng = tw + dlng * (np.arange(CELLS) + 0.5)
        LNG, LAT = np.meshgrid(lng, lat)
        X, Y = fwd.transform(LNG, LAT)
        ci = np.clip(((X - x0) / RES).astype(int), 0, nx - 1)
        ri = np.clip(((y1 - Y) / RES).astype(int), 0, ny - 1)
        tile = cls[ri, ci].copy()
        GT = from_origin(tw, ts + TILE_LAT, dlng, dlat)
        tb = sbox(tw, ts, tw + TILE_LNG, ts + TILE_LAT)
        def lines(key):
            out = []
            for c in cv[key]:
                if len(c) >= 2:
                    l = LineString(c)
                    if l.intersects(tb):
                        out.append((l, 1))
            return out
        def mask(shapes):
            return rasterize(shapes, out_shape=(CELLS, CELLS), transform=GT, all_touched=True).astype(bool) if shapes else np.zeros((CELLS, CELLS), bool)
        lat_m = 111320.0
        lng_m = 111320.0 * math.cos(math.radians(ts + TILE_LAT / 2))
        lakes = []
        for c in cv['lake']:
            if len(c) >= 4:
                p = Polygon(c)
                if p.intersects(tb):
                    p = p.buffer(0)
                    if p.area * lat_m * lng_m >= LAKE_MIN_M2:
                        lakes.append((p, 1))
        lake = mask(lakes)
        trail = mask(lines('trail'))
        road = mask(lines('road'))
        bridge = binary_dilation(trail | road, iterations=1)
        tile &= np.uint8(~BITS['river'] & 0xFF) | np.where(bridge, 0, BITS['river']).astype(np.uint8)
        tile[lake] = (tile[lake] & ~np.uint8(BITS['river'] | BITS['creek'] | BITS['cliff'] | BITS['steep'] | BITS['ridge'])) | BITS['lake']
        tile[trail] |= BITS['trail']
        tile[road] |= BITS['road']
        key = f'{i}_{j}'
        with open(os.path.join(out_dir, f'{key}.bin'), 'wb') as fh:
            fh.write(zlib.compress(tile.tobytes(), 9))
        written.append(key)
    print(f'  {len(written)} tiles in {time.time() - t0:.0f}s', flush=True)
    return written


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('dem_dir')
    ap.add_argument('canvec_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--regions', default=','.join(str(i) for i in range(len(REGIONS))))
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)
    tiles = []
    for k in map(int, a.regions.split(',')):
        tiles += build_region(REGIONS[k], a.dem_dir, a.canvec_dir, a.out_dir)
    have = sorted({f[:-4] for f in os.listdir(a.out_dir) if f.endswith('.bin')})
    json.dump({
        'version': VERSION,
        'source': SOURCE,
        'method': (f'Cliff: slope {CLIFF_DEG:g}° or more; steep: {STEEP_DEG:g}-{CLIFF_DEG:g}°; river: drains {RIVER_KM2:g} km² or more (cleared at road and trail crossings); '
                   f'creek: drains {CREEK_KM2:g} km² or more; ridge: {RIDGE_TPI_M:g} m above the {RIDGE_WIN_M:g} m mean and under {RIDGE_MAX_DEG:g}°; lakes over 1 ha; '
                   f'{RES:g} m grid. Thresholds are EXERCISE values, not research data.'),
        'bits': BITS,
        'cells': CELLS,
        'tileLat': TILE_LAT, 'tileLng': TILE_LNG, 'south': SOUTH, 'west': WEST,
        'regions': [[s, w, n, e] for (s, w, n, e) in REGIONS],
        'tiles': have,
    }, open(os.path.join(a.out_dir, 'index.json'), 'w'), indent=1)
    print('index written,', len(have), 'tiles')


if __name__ == '__main__':
    main()

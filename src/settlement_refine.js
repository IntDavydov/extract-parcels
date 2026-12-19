'use strict';

// Settlement precision helpers:
//  1. OSM place nodes (name / population / koatuu) become named pins.
//  2. Unnamed built-up polygons (HOTOSM) are named from the place node they contain / lie next to.
//  3. Villages that have NO polygon get one built from Microsoft building footprints
//     (clustered around the village point), or - for tiny hamlets with no buildings at all -
//     a small circle around the point. Every produced polygon carries `_source` so the user can see how it was made.

const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const turfBuffer = require('@turf/buffer').default || require('@turf/buffer');
const turfUnion = require('@turf/union').default || require('@turf/union');

const MS_LINKS_URL = 'https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv';
const UA = 'LandManagement-desktop/1.0';
const GENERIC_NAME = /^(Settlement|Custom Settlement|Unnamed built-up area)( \d+)?$/i;
const PLACE_RANK = { city: 5, town: 4, village: 3, suburb: 2, hamlet: 1 };
const CIRCLE_RADIUS_M = { city: 800, town: 500, village: 200, suburb: 200, hamlet: 120 };

function distM(a, b) {
  const dx = (a[0] - b[0]) * 111320 * Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180);
  const dy = (a[1] - b[1]) * 111320;
  return Math.sqrt(dx * dx + dy * dy);
}

function ringContains(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polysOf(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}

function geomContains(geom, pt) {
  return polysOf(geom).some((p) => p[0] && ringContains(pt, p[0]) && !p.slice(1).some((h) => ringContains(pt, h)));
}

// Minimum distance (m) from a point to the polygon outline vertices, densified along edges.
function distToPolygon(geom, pt) {
  if (geomContains(geom, pt)) return 0;
  let best = Infinity;
  for (const poly of polysOf(geom)) {
    const ring = poly[0] || [];
    for (let i = 0; i < ring.length - 1; i++) {
      const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
      const segLen = distM(ring[i], ring[i + 1]);
      const steps = Math.max(1, Math.ceil(segLen / 50));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const d = distM(pt, [ax + (bx - ax) * t, ay + (by - ay) * t]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

function placeNodeName(p) {
  return String(p['name:uk'] || p.name || '').trim();
}

function cleanKey(s) {
  return String(s || '').toLowerCase().replace(/[’'`ʼ]/g, "'").replace(/\s+/g, ' ').trim();
}

/** Keep OSM place POINT features (city/town/village/hamlet/suburb) that have a name. */
function collectPlaceNodes(features) {
  const out = [];
  for (const f of features || []) {
    if (!f || !f.geometry || f.geometry.type !== 'Point') continue;
    const p = f.properties || {};
    if (!PLACE_RANK[p.place]) continue;
    const name = placeNodeName(p);
    if (!name) continue;
    out.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: f.geometry.coordinates },
      properties: {
        name,
        'name:uk': p['name:uk'] || '',
        'name:en': p['name:en'] || '',
        place: p.place,
        population: p.population || '',
        koatuu: p.koatuu || '',
        katottg: p.katotth || p.katottg || '',
        osm_id: f.id || p.id || '',
        _source: 'osm_place',
      },
    });
  }
  return out;
}

// ---------- Microsoft building footprints ----------

function httpGetBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA }, timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        return resolve(httpGetBuffer(new URL(res.headers.location, url).toString(), redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function quadKey(lon, lat, z) {
  const sin = Math.sin(lat * Math.PI / 180);
  const n = 2 ** z;
  const x = Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const y = Math.min(n - 1, Math.max(0, Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n)));
  let key = '';
  for (let i = z; i > 0; i--) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if (x & mask) digit += 1;
    if (y & mask) digit += 2;
    key += digit;
  }
  return key;
}

async function loadUkraineTileIndex(cacheDir, onProgress) {
  const csvPath = path.join(cacheDir, 'ms_buildings_ukraine_links.json');
  const maxAge = 30 * 24 * 3600 * 1000;
  try {
    const st = fs.statSync(csvPath);
    if (Date.now() - st.mtimeMs < maxAge) return JSON.parse(fs.readFileSync(csvPath, 'utf8'));
  } catch (_) { /* fetch below */ }
  onProgress('  ↓ Downloading Microsoft building-footprint index…');
  const csv = (await httpGetBuffer(MS_LINKS_URL)).toString('utf8');
  const index = {};
  for (const line of csv.split(/\r?\n/)) {
    if (!line.startsWith('Ukraine,')) continue;
    const parts = line.split(',');
    index[parts[1]] = parts[2];
  }
  if (!Object.keys(index).length) throw new Error('no Ukraine rows in building footprint index');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(csvPath, JSON.stringify(index));
  return index;
}

async function loadTile(quadkey, url, cacheDir, onProgress) {
  const file = path.join(cacheDir, `ms_buildings_${quadkey}.gz`);
  let buf = null;
  try {
    const st = fs.statSync(file);
    if (st.size > 1000) buf = fs.readFileSync(file);
  } catch (_) { /* download */ }
  if (!buf) {
    onProgress(`  ↓ Downloading building footprints tile ${quadkey}…`);
    buf = await httpGetBuffer(url);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, buf);
  }
  return zlib.gunzipSync(buf).toString('utf8');
}

/** Returns [{c:[lon,lat]}] building anchor points inside any of the windows ([w,s,e,n]). */
function extractBuildingPoints(text, windows) {
  const pts = [];
  const re = /\[\[\[(-?[\d.]+),\s*(-?[\d.]+)\]/;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    const m = re.exec(line);
    if (!m) continue;
    const lon = +m[1], lat = +m[2];
    if (windows.some((w) => lon >= w[0] && lon <= w[2] && lat >= w[1] && lat <= w[3])) pts.push([lon, lat]);
  }
  return pts;
}

/** Group building points into connected clusters (link distance linkM) and return the ones touching `center`. */
function clusterAround(points, center, seedM, linkM) {
  const cell = linkM / 111320 * 1.0;
  const grid = new Map();
  const key = (p) => `${Math.floor(p[0] / (cell / Math.cos(center[1] * Math.PI / 180)))}|${Math.floor(p[1] / cell)}`;
  points.forEach((p, i) => {
    const k = key(p);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const seen = new Uint8Array(points.length);
  const result = [];
  const stack = [];
  points.forEach((p, i) => {
    if (seen[i] || distM(p, center) > seedM) return;
    seen[i] = 1; stack.push(i);
    while (stack.length) {
      const cur = points[stack.pop()];
      result.push(cur);
      const cx = Math.floor(cur[0] / (cell / Math.cos(center[1] * Math.PI / 180)));
      const cy = Math.floor(cur[1] / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx}|${cy + dy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (!seen[j] && distM(points[j], cur) <= linkM) { seen[j] = 1; stack.push(j); }
        }
      }
    }
  });
  return result;
}

function outlineFromPoints(points, radiusM) {
  // Thin out dense clusters so the union stays fast (grid ~ radius/2).
  const step = radiusM / 2 / 111320;
  const kept = new Map();
  for (const p of points) {
    const k = `${Math.round(p[0] / (step / 0.65))}|${Math.round(p[1] / step)}`;
    if (!kept.has(k)) kept.set(k, p);
  }
  const circles = [...kept.values()].map((p) => turfBuffer({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: p } }, radiusM / 1000, { units: 'kilometers', steps: 8 }));
  if (!circles.length) return null;
  let acc = circles[0];
  // Balanced pairwise union (much faster than a linear fold).
  let layer = circles;
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 >= layer.length) { next.push(layer[i]); continue; }
      try {
        next.push(turfUnion({ type: 'FeatureCollection', features: [layer[i], layer[i + 1]] }) || layer[i]);
      } catch (_) { next.push(layer[i]); }
    }
    layer = next;
  }
  acc = layer[0];
  return acc && acc.geometry ? acc.geometry : null;
}

function circlePolygon(center, radiusM) {
  const f = turfBuffer({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: center } }, radiusM / 1000, { units: 'kilometers', steps: 24 });
  return f.geometry;
}

/**
 * Main entry.
 * @param {object} o
 *  boundaries  - existing settlement polygon features
 *  pins        - existing pin features
 *  placeNodes  - from collectPlaceNodes()
 *  areaGeom    - polygon of the selected hromada/area (nodes outside are ignored) or null
 *  bbox        - {south,west,north,east}
 *  cacheDir    - cache folder
 *  onProgress  - logger
 * @returns {{boundaries, pins, changed}}
 */
async function refineSettlements({ boundaries, pins, placeNodes, areaGeom, bbox, cacheDir, onProgress }) {
  const log = onProgress || (() => {});
  let nodes = (placeNodes || []).filter((n) => {
    const c = n.geometry.coordinates;
    if (areaGeom) return geomContains(areaGeom, c);
    return c[0] >= bbox.west && c[0] <= bbox.east && c[1] >= bbox.south && c[1] <= bbox.north;
  });
  // one node per name+place within 1 km (OSM sometimes has duplicates)
  const uniq = [];
  for (const n of nodes) {
    if (!uniq.some((u) => cleanKey(u.properties.name) === cleanKey(n.properties.name) && distM(u.geometry.coordinates, n.geometry.coordinates) < 1000)) uniq.push(n);
  }
  nodes = uniq;
  log(`📍 Settlement precision: ${nodes.length} named OSM place node(s) in area`);

  const outBoundaries = boundaries.map((b) => ({ ...b, properties: { ...b.properties } }));
  const stats = { named: 0, fromBuildings: 0, circles: 0, matched: 0 };

  // --- 1. Name unnamed polygons from place nodes ---
  const nodeHasPolygon = new Array(nodes.length).fill(false);
  for (const b of outBoundaries) {
    const nm = String(b.properties.name || '').trim();
    const generic = !nm || GENERIC_NAME.test(nm);
    let best = null;
    nodes.forEach((n, i) => {
      const d = distToPolygon(b.geometry, n.geometry.coordinates);
      if (d === 0) { nodeHasPolygon[i] = true; }
      else if (d <= 150) { nodeHasPolygon[i] = true; }
      if (!generic) return;
      if (d > 400) return;
      const rank = PLACE_RANK[n.properties.place] || 0;
      const score = (d === 0 ? 1e6 : 0) + rank * 1000 - d;
      if (!best || score > best.score) best = { n, score, i };
    });
    if (generic && best) {
      const p = best.n.properties;
      b.properties.name = p.name;
      if (p['name:uk']) b.properties['name:uk'] = p['name:uk'];
      b.properties.place = p.place;
      if (p.population) b.properties.population = p.population;
      if (p.koatuu) b.properties.koatuu = p.koatuu;
      b.properties._named_by = 'osm_place_node';
      stats.named++;
    } else if (generic) {
      b.properties.name = `Unnamed built-up area`;
    } else {
      // named polygon: if its name equals a node name, enrich it
      const hit = nodes.find((n) => cleanKey(n.properties.name) === cleanKey(nm) && distToPolygon(b.geometry, n.geometry.coordinates) <= 400);
      if (hit) {
        stats.matched++;
        if (hit.properties.population && !b.properties.population) b.properties.population = hit.properties.population;
        if (hit.properties.koatuu && !b.properties.koatuu) b.properties.koatuu = hit.properties.koatuu;
      }
    }
  }
  // number leftovers
  let un = 1;
  for (const b of outBoundaries) {
    if (b.properties.name === 'Unnamed built-up area') b.properties.name = `Unnamed built-up area ${un++}`;
  }
  log(`  → Named ${stats.named} previously unnamed settlement polygon(s) from OSM place nodes`);

  // --- 2. Polygons for nodes with no polygon ---
  const missing = nodes.filter((_, i) => !nodeHasPolygon[i]);
  if (missing.length) {
    log(`  → ${missing.length} village point(s) have no boundary polygon: ${missing.map((n) => n.properties.name).join(', ')}`);
    let tileIndex = null;
    try { tileIndex = await loadUkraineTileIndex(cacheDir, log); } catch (e) { log(`  ⚠ Building footprints unavailable (${e.message}) - using small circles instead`); }
    let points = [];
    if (tileIndex) {
      const pad = 0.03; // ~3 km window around each node
      const windows = missing.map((n) => {
        const [lon, lat] = n.geometry.coordinates;
        return [lon - pad * 1.5, lat - pad, lon + pad * 1.5, lat + pad];
      });
      const keys = new Set();
      for (const w of windows) {
        for (const [lo, la] of [[w[0], w[1]], [w[0], w[3]], [w[2], w[1]], [w[2], w[3]]]) keys.add(quadKey(lo, la, 9));
      }
      for (const k of keys) {
        if (!tileIndex[k]) continue;
        try {
          const text = await loadTile(k, tileIndex[k], cacheDir, log);
          points = points.concat(extractBuildingPoints(text, windows));
        } catch (e) {
          log(`  ⚠ Could not load building tile ${k}: ${e.message}`);
        }
      }
      log(`  → ${points.length} building footprints near those villages`);
    }
    for (const n of missing) {
      const c = n.geometry.coordinates;
      const p = n.properties;
      let geometry = null;
      let source = 'osm_place_circle';
      if (points.length) {
        const cluster = clusterAround(points, c, 600, 120);
        if (cluster.length >= 5) {
          try { geometry = outlineFromPoints(cluster, 45); } catch (_) { geometry = null; }
          if (geometry) source = 'ms_buildings';
        }
      }
      if (!geometry) geometry = circlePolygon(c, CIRCLE_RADIUS_M[p.place] || 150);
      if (source === 'ms_buildings') stats.fromBuildings++; else stats.circles++;
      outBoundaries.push({
        type: 'Feature',
        geometry,
        properties: {
          name: p.name,
          ...(p['name:uk'] ? { 'name:uk': p['name:uk'] } : {}),
          place: p.place,
          ...(p.population ? { population: p.population } : {}),
          ...(p.koatuu ? { koatuu: p.koatuu } : {}),
          _layer: 'Settlements',
          _type: 'settlement',
          _source: source,
        },
      });
    }
    log(`  → Built ${stats.fromBuildings} boundary(ies) from building footprints, ${stats.circles} approximate circle(s)`);
  }

  // --- 3. Pins: OSM place nodes first, keep other pins that do not duplicate one ---
  const nodePins = nodes.map((n) => ({
    type: 'Feature',
    geometry: n.geometry,
    properties: {
      name: n.properties.name,
      name1: n.properties.name,
      place: n.properties.place,
      ...(n.properties.population ? { population: n.properties.population } : {}),
      ...(n.properties.koatuu ? { koatuu: n.properties.koatuu } : {}),
      _layer: 'Settlements',
      _type: 'settlement_pin',
      _source: 'osm_place',
    },
  }));
  const keptPins = (pins || []).filter((p) => {
    const nm = cleanKey(p.properties?.name1 || p.properties?.name);
    return !nodePins.some((n) => cleanKey(n.properties.name) === nm && distM(n.geometry.coordinates, p.geometry.coordinates) < 3000);
  });
  const outPins = nodePins.concat(keptPins);
  log(`  → Settlement pins: ${nodePins.length} from OSM place nodes + ${keptPins.length} other`);

  return { boundaries: outBoundaries, pins: outPins, stats, changed: stats.named + stats.fromBuildings + stats.circles + nodePins.length > 0 };
}

module.exports = { collectPlaceNodes, refineSettlements, _internal: { quadKey, geomContains, distToPolygon, clusterAround, outlineFromPoints, extractBuildingPoints } };

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// Resolve [lat, lng] -> ISO 3166-1 alpha-2 country code (or null), used for
// region routing and for defaulting the label/address language. Two modes,
// chosen by COUNTRY_RESOLVER:
//
// - "local" (default): point-in-polygon against bundled Natural Earth borders
//   (public domain). No ALS call, sub-millisecond, no ALS charge. Near a border
//   it can disagree with ALS by up to a few hundred metres; offshore points and
//   areas without an ISO code resolve to null (→ home region).
// - "als": ReverseGeocode in the home region on every lookup. Matches what ALS
//   itself reports, at the cost of one extra ALS call (latency + charge) per
//   lookup. Nothing is cached: the request uses IntendedUse=SingleUse, and AWS
//   Service Terms §82.4(a) only allows storing/caching geocoding results that
//   were requested with IntendedUse=Storage — and for HERE data in Japan not at
//   all (§82.5(a)).
const COUNTRY_RESOLVER_MODES = Object.freeze(["local", "als"]);

const DEFAULT_BOUNDARIES_FILE = path.join(__dirname, "..", "data", "country-boundaries.json.gz");

// Bounding box of a flat [x0, y0, x1, y1, ...] ring.
function ringBbox(ring) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i];
    const y = ring[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function inBbox(b, x, y) {
  return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
}

// Even-odd ray cast against one flat ring.
function inRing(ring, x, y) {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    const xj = ring[j];
    const yj = ring[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Inside the outer ring and not inside any hole.
function inPolygon(polygon, x, y) {
  if (!inBbox(polygon.bbox, x, y) || !inRing(polygon.rings[0], x, y)) return false;
  for (let h = 1; h < polygon.rings.length; h++) {
    if (inRing(polygon.rings[h], x, y)) return false;
  }
  return true;
}

// Build the in-memory index from the parsed boundary payload: per country a
// bbox, and per polygon a bbox plus Float64Array rings. The two bbox levels mean
// a lookup ray-casts only the one or two polygons that can actually contain it.
function indexBoundaries(data) {
  const countries = data.countries.map(({ code, polygons }) => {
    const indexed = polygons.map((rings) => {
      const typed = rings.map((r) => Float64Array.from(r));
      return { bbox: ringBbox(typed[0]), rings: typed };
    });
    const bbox = indexed.reduce(
      (acc, p) => [
        Math.min(acc[0], p.bbox[0]),
        Math.min(acc[1], p.bbox[1]),
        Math.max(acc[2], p.bbox[2]),
        Math.max(acc[3], p.bbox[3]),
      ],
      [Infinity, Infinity, -Infinity, -Infinity]
    );
    return { code, bbox, polygons: indexed };
  });
  return { source: data.source, countries, codes: new Set(countries.map((c) => c.code)) };
}

// Load and index the bundled boundary file. Throws (→ startup fails) when the
// file is missing or unreadable: silently routing everything to home would
// hide a broken image.
function loadCountryBoundaries(file = DEFAULT_BOUNDARIES_FILE) {
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    if (e.code === "ENOENT") {
      throw new Error(
        `Country boundary data not found at ${file}. Regenerate it with ` +
          `"npm run build:boundaries", or set COUNTRY_RESOLVER=als.`
      );
    }
    throw e;
  }
  return indexBoundaries(JSON.parse(zlib.gunzipSync(raw)));
}

// Synchronous core of the local resolver, exported for tests.
function lookupCountry(index, lat, lng) {
  const x = Number(lng);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  for (const country of index.countries) {
    if (!inBbox(country.bbox, x, y)) continue;
    for (const polygon of country.polygons) {
      if (inPolygon(polygon, x, y)) return country.code;
    }
  }
  return null;
}

function createLocalCountryResolver({ boundaries }) {
  return {
    mode: "local",
    // Async to keep one contract with the ALS mode.
    async toCountry(lat, lng) {
      return lookupCountry(boundaries, lat, lng);
    },
  };
}

function createAlsCountryResolver({ homeRegion, getKey, reverseGeocodeCountry }) {
  return {
    mode: "als",
    async toCountry(lat, lng) {
      try {
        return await reverseGeocodeCountry({ region: homeRegion, key: getKey(homeRegion), lat, lng });
      } catch (err) {
        // Best-effort routing guess: an ALS error degrades to null (caller falls
        // back to the home region) instead of failing the request.
        console.warn(`[country] ${homeRegion} reverse-geocode failed, degrading to home: ${err.message}`);
        return null;
      }
    },
  };
}

function createCountryResolver({ mode, boundaries, homeRegion, getKey, reverseGeocodeCountry }) {
  if (mode === "local") return createLocalCountryResolver({ boundaries });
  if (mode === "als") return createAlsCountryResolver({ homeRegion, getKey, reverseGeocodeCountry });
  throw new Error(`Unknown country resolver mode "${mode}"`);
}

module.exports = {
  COUNTRY_RESOLVER_MODES,
  DEFAULT_BOUNDARIES_FILE,
  indexBoundaries,
  loadCountryBoundaries,
  lookupCountry,
  createCountryResolver,
};

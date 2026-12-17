#!/usr/bin/env node
// Build data/country-boundaries.json.gz from a PINNED Natural Earth release.
//
// Natural Earth is public domain (https://www.naturalearthdata.com/about/terms-of-use/),
// so the generated file can ship in the repo and the container image. It is NOT
// Amazon Location Service data, which is why the "local" country resolver can
// keep it in memory without the caching restrictions of AWS Service Terms §82.
//
// The source is pinned by release tag AND SHA-256: a build either reproduces the
// committed file exactly or fails loudly. To upgrade, change SOURCE.version and
// SOURCE.sha256 together, rerun, and review the printed code-set diff (see the
// README section "Updating the country boundary data").
//
// Usage:
//   node scripts/build-country-boundaries.js              # download the pinned file
//   node scripts/build-country-boundaries.js <file.json>  # use a local copy (offline);
//                                                          # its checksum is still verified
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const SOURCE = {
  name: "Natural Earth 1:10m Admin 0 – Map Subunits",
  version: "v5.1.2",
  url:
    "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/" +
    "ne_10m_admin_0_map_subunits.geojson",
  sha256: "76896018b9265072d8063e118e46df765be0ceb54a803b1a2571ebe25b36a071",
  license: "Public domain (Natural Earth terms of use)",
};

// 5 decimals ≈ 1.1 m — far finer than Natural Earth's 1:10m border accuracy (a
// few hundred metres), so rounding costs nothing and shrinks the file. Geometry
// simplification was measured and rejected: the 1:10m data is already
// generalized, so even a 55 m tolerance removed only ~5% of vertices.
const COORD_DECIMALS = 5;
// The download is ~14 MB and covers the whole body; fail instead of hanging
// forever on a stalled connection. On a slow link, download the file yourself
// and pass its path (the checksum is verified either way).
const DOWNLOAD_TIMEOUT_MS = 600_000;

const OUT_FILE = path.join(__dirname, "..", "data", "country-boundaries.json.gz");

// ISO 3166-1 alpha-2 for a feature, or null when Natural Earth has none.
//
// ISO_A2_EH comes first: ISO_A2 is "-99" for France/Norway/Kosovo and "CN-TW"
// for Taiwan, and the map-subunit rows for overseas regions carry sub-division
// codes there ("FR-974") while ISO_A2_EH holds the country code ALS reports
// (RE). The U.S. Minor Outlying Islands are the one case where ISO_A2_EH is the
// parent ("US") although ISO 3166 assigns its own code, so ADM0_A3 restores UM.
function pickCountryCode(props) {
  if (props.ADM0_A3 === "UMI") return "UM";
  for (const candidate of [props.ISO_A2_EH, props.ISO_A2]) {
    if (/^[A-Z]{2}$/.test(candidate || "")) return candidate;
  }
  // A few subunits carry only an ISO 3166-2 subdivision code (Melilla: "ES-ML");
  // the country is its prefix.
  const subdivision = /^([A-Z]{2})-[A-Z0-9]+$/.exec(props.ISO_A2_EH || "");
  return subdivision ? subdivision[1] : null;
}

// Flatten a ring to [x0, y0, x1, y1, ...] with rounded coordinates. The flat form
// is roughly half the JSON size of nested pairs and loads straight into a
// Float64Array.
function flattenRing(ring) {
  const factor = 10 ** COORD_DECIMALS;
  const flat = [];
  for (const [x, y] of ring) {
    flat.push(Math.round(x * factor) / factor, Math.round(y * factor) / factor);
  }
  return flat;
}

function polygonsOf(geometry) {
  if (!geometry) return [];
  if (geometry.type === "Polygon") return [geometry.coordinates];
  if (geometry.type === "MultiPolygon") return geometry.coordinates;
  return [];
}

// GeoJSON FeatureCollection → { countries: [{ code, polygons: [[flatRing, ...holes]] }] }.
// Features sharing a code (England/Scotland/..., Corsica) merge into one entry.
// Features without an ISO code (Somaliland, N. Cyprus, buffer zones) are dropped
// and reported, so points there fall back to the home region.
function buildBoundaries(geojson) {
  const byCode = new Map();
  const skipped = [];
  let vertices = 0;
  for (const feature of geojson.features) {
    const code = pickCountryCode(feature.properties || {});
    if (!code) {
      skipped.push(feature.properties?.NAME || "(unnamed)");
      continue;
    }
    const polygons = byCode.get(code) || [];
    for (const polygon of polygonsOf(feature.geometry)) {
      polygons.push(
        polygon.map((ring) => {
          vertices += ring.length;
          return flattenRing(ring);
        })
      );
    }
    byCode.set(code, polygons);
  }
  const countries = [...byCode.keys()]
    .sort()
    .map((code) => ({ code, polygons: byCode.get(code) }));
  return { countries, skipped: skipped.sort(), vertices };
}

async function readSource(localPath) {
  if (localPath) return fs.readFileSync(localPath);
  const res = await fetch(SOURCE.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${SOURCE.url}`);
  return Buffer.from(await res.arrayBuffer());
}

function previousCodes() {
  try {
    const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(OUT_FILE)));
    return new Set(data.countries.map((c) => c.code));
  } catch {
    return new Set();
  }
}

async function main() {
  const raw = await readSource(process.argv[2]);
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
  if (sha256 !== SOURCE.sha256) {
    throw new Error(
      `Checksum mismatch for ${SOURCE.name} ${SOURCE.version}: expected ${SOURCE.sha256}, got ${sha256}. ` +
        `If you are upgrading on purpose, update SOURCE.version, SOURCE.url and SOURCE.sha256 together.`
    );
  }

  const { countries, skipped, vertices } = buildBoundaries(JSON.parse(raw));
  const before = previousCodes();
  const after = new Set(countries.map((c) => c.code));

  // Deterministic output (no timestamp, sorted codes, gzip mtime 0) so a rebuild
  // from the same pinned source produces a byte-identical file and a clean diff.
  const payload = {
    source: { name: SOURCE.name, version: SOURCE.version, url: SOURCE.url, sha256, license: SOURCE.license },
    coordinateDecimals: COORD_DECIMALS,
    countries,
  };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, zlib.gzipSync(JSON.stringify(payload), { level: 9 }));

  console.log(`Wrote ${path.relative(process.cwd(), OUT_FILE)} (${fs.statSync(OUT_FILE).size} bytes)`);
  console.log(`  ${SOURCE.name} ${SOURCE.version}: ${after.size} country codes, ${vertices} vertices`);
  console.log(`  features without an ISO code (resolve to null → home region): ${skipped.join(", ")}`);
  if (before.size) {
    const added = [...after].filter((c) => !before.has(c));
    const removed = [...before].filter((c) => !after.has(c));
    console.log(`  codes added: ${added.join(", ") || "(none)"}; removed: ${removed.join(", ") || "(none)"}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  });
}

module.exports = { pickCountryCode, flattenRing, buildBoundaries, SOURCE };

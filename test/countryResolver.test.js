const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  indexBoundaries,
  loadCountryBoundaries,
  lookupCountry,
  createCountryResolver,
} = require("../src/countryResolver");

// A 10x10 square "AA" with a 2x2 hole, plus a two-island "BB". Flat rings,
// closed (first point repeated), exactly as the build script writes them.
const square = (x0, y0, x1, y1) => [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0];
const synthetic = indexBoundaries({
  source: { name: "test", version: "0" },
  countries: [
    { code: "AA", polygons: [[square(0, 0, 10, 10), square(4, 4, 6, 6)]] },
    { code: "BB", polygons: [[square(20, 0, 22, 2)], [square(30, 0, 32, 2)]] },
  ],
});

test("local lookup: inside, inside a hole, outside, and each island of a multipolygon", () => {
  assert.strictEqual(lookupCountry(synthetic, 1, 1), "AA");
  assert.strictEqual(lookupCountry(synthetic, 5, 5), null, "a hole is not part of the country");
  assert.strictEqual(lookupCountry(synthetic, 15, 15), null);
  assert.strictEqual(lookupCountry(synthetic, 1, 21), "BB");
  assert.strictEqual(lookupCountry(synthetic, 1, 31), "BB");
  assert.strictEqual(lookupCountry(synthetic, 1, 26), null, "between the islands");
});

test("local lookup rejects non-numeric coordinates instead of guessing", () => {
  assert.strictEqual(lookupCountry(synthetic, "x", 1), null);
  assert.strictEqual(lookupCountry(synthetic, NaN, 1), null);
});

test("local resolver never calls ALS", async () => {
  const resolver = createCountryResolver({
    mode: "local",
    boundaries: synthetic,
    reverseGeocodeCountry: async () => {
      throw new Error("must not be called");
    },
  });
  assert.strictEqual(resolver.mode, "local");
  assert.strictEqual(await resolver.toCountry(1, 1), "AA");
});

test("als resolver calls the home region with its key on EVERY lookup (no cache)", async () => {
  const calls = [];
  const resolver = createCountryResolver({
    mode: "als",
    homeRegion: "ap-northeast-1",
    getKey: (r) => (r === "ap-northeast-1" ? "k1" : "x"),
    reverseGeocodeCountry: async (args) => {
      calls.push(args);
      return "JP";
    },
  });
  assert.strictEqual(await resolver.toCountry(35.681, 139.761), "JP");
  // Same ~1 km cell the removed cache would have answered from memory.
  assert.strictEqual(await resolver.toCountry(35.689, 139.769), "JP");
  assert.strictEqual(calls.length, 2, "SingleUse results must not be reused");
  assert.strictEqual(calls[0].region, "ap-northeast-1");
  assert.strictEqual(calls[0].key, "k1");
});

test("als resolver degrades to null on an ALS error", async () => {
  const resolver = createCountryResolver({
    mode: "als",
    homeRegion: "ap-northeast-1",
    getKey: () => "k1",
    reverseGeocodeCountry: async () => {
      throw new Error("ALS 403");
    },
  });
  assert.strictEqual(await resolver.toCountry(35.6, 139.7), null);
});

test("unknown resolver mode throws", () => {
  assert.throws(() => createCountryResolver({ mode: "cached" }), /Unknown country resolver mode/);
});

test("missing boundary file names the fix", () => {
  assert.throws(() => loadCountryBoundaries("/nonexistent/country-boundaries.json.gz"), /build:boundaries|COUNTRY_RESOLVER=als/);
});

// --- the bundled Natural Earth data ---

const bundled = loadCountryBoundaries();

test("bundled data records its pinned source", () => {
  assert.strictEqual(bundled.source.version, "v5.1.2");
  assert.match(bundled.source.sha256, /^[0-9a-f]{64}$/);
  assert.match(bundled.source.license, /public domain/i);
});

test("bundled data resolves reference points, including the tricky ISO codes", () => {
  const cases = [
    ["Tokyo", 35.6812, 139.7671, "JP"],
    ["Singapore downtown", 1.2834, 103.8607, "SG"],
    ["Singapore Woodlands (border)", 1.4382, 103.789, "SG"],
    ["Johor Bahru (across the strait)", 1.4927, 103.7414, "MY"],
    ["Bangkok", 13.7563, 100.5018, "TH"],
    ["Jakarta", -6.2088, 106.8456, "ID"],
    ["Manila", 14.5995, 120.9842, "PH"],
    ["Ho Chi Minh City", 10.7769, 106.7009, "VN"],
    // Natural Earth's ISO_A2 is "CN-TW" for Taiwan and "-99" for France/Norway.
    ["Taipei", 25.033, 121.5654, "TW"],
    ["Paris", 48.8566, 2.3522, "FR"],
    ["Oslo", 59.9139, 10.7522, "NO"],
    ["Hong Kong", 22.2793, 114.1628, "HK"],
    ["Macau", 22.1987, 113.5439, "MO"],
    ["Strasbourg", 48.5734, 7.7521, "FR"],
    ["Kehl (across the Rhine)", 48.5726, 7.8154, "DE"],
    // Overseas regions carry their own ISO code, as ALS reports them.
    ["Saint-Denis, Réunion", -20.8823, 55.4504, "RE"],
    ["Cayenne, French Guiana", 4.9224, -52.3135, "GF"],
    ["Melilla (subdivision code only)", 35.2923, -2.9381, "ES"],
    ["Wake Atoll", 19.2823, 166.647, "UM"],
    ["New York", 40.7128, -74.006, "US"],
    ["São Paulo", -23.5505, -46.6333, "BR"],
  ];
  for (const [name, lat, lng, want] of cases) {
    assert.strictEqual(lookupCountry(bundled, lat, lng), want, name);
  }
  assert.strictEqual(lookupCountry(bundled, 0, -150), null, "open ocean has no country");
});

test("every country in the example mapping is reachable from lat/lng", () => {
  const mappingFile = path.join(__dirname, "..", "config", "country-region-map-example.json");
  const mapped = Object.values(JSON.parse(fs.readFileSync(mappingFile, "utf8")))
    .flat()
    .filter((cc) => cc !== "*");
  const missing = mapped.filter((cc) => !bundled.codes.has(cc));
  assert.deepStrictEqual(missing, [], `no boundary for: ${missing.join(", ")}`);
});

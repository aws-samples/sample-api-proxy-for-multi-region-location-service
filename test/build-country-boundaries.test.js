const { test } = require("node:test");
const assert = require("node:assert");
const { pickCountryCode, flattenRing, buildBoundaries } = require("../scripts/build-country-boundaries");

test("pickCountryCode prefers ISO_A2_EH over the -99 / CN-TW / FR-974 values in ISO_A2", () => {
  assert.strictEqual(pickCountryCode({ ISO_A2: "-99", ISO_A2_EH: "FR" }), "FR");
  assert.strictEqual(pickCountryCode({ ISO_A2: "CN-TW", ISO_A2_EH: "TW" }), "TW");
  assert.strictEqual(pickCountryCode({ ISO_A2: "FR-974", ISO_A2_EH: "RE" }), "RE");
  assert.strictEqual(pickCountryCode({ ISO_A2: "JP", ISO_A2_EH: "JP" }), "JP");
});

test("pickCountryCode restores UM, reduces a subdivision code, and drops features without a code", () => {
  assert.strictEqual(pickCountryCode({ ADM0_A3: "UMI", ISO_A2: "-99", ISO_A2_EH: "US" }), "UM");
  assert.strictEqual(pickCountryCode({ ISO_A2: "-99", ISO_A2_EH: "ES-ML" }), "ES");
  assert.strictEqual(pickCountryCode({ ISO_A2: "-99", ISO_A2_EH: "-99" }), null);
});

test("flattenRing rounds to 5 decimals in x,y order", () => {
  assert.deepStrictEqual(flattenRing([[139.7671234, 35.6812345], [1, 2]]), [139.76712, 35.68123, 1, 2]);
});

test("buildBoundaries merges features by code, sorts codes, and reports skipped features", () => {
  const ring = [[0, 0], [1, 0], [1, 1], [0, 0]];
  const feature = (props, type = "Polygon") => ({
    properties: props,
    geometry: { type, coordinates: type === "Polygon" ? [ring] : [[ring], [ring]] },
  });
  const out = buildBoundaries({
    features: [
      feature({ NAME: "England", ISO_A2: "GB", ISO_A2_EH: "GB" }),
      feature({ NAME: "Scotland", ISO_A2: "GB", ISO_A2_EH: "GB" }, "MultiPolygon"),
      feature({ NAME: "Austria", ISO_A2: "AT", ISO_A2_EH: "AT" }),
      feature({ NAME: "Somaliland", ISO_A2: "-99", ISO_A2_EH: "-99" }),
    ],
  });
  assert.deepStrictEqual(out.countries.map((c) => c.code), ["AT", "GB"]);
  assert.strictEqual(out.countries[1].polygons.length, 3);
  assert.deepStrictEqual(out.skipped, ["Somaliland"]);
});

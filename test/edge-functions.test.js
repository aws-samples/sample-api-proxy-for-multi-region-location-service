const { test } = require("node:test");
const assert = require("node:assert");
const {
  tileFunctionCode,
  API_ORIGIN_ALLOWLIST_CODE,
} = require("../scripts/edge-functions");

// Run CloudFront Function source in Node. The runtime-only `import cf from
// 'cloudfront'` line is replaced by an injected `cf` whose KVS handle is backed
// by a Set (or throws, to model a KVS read failure).
function load(code, { keys = [], kvsThrows = false } = {}) {
  const set = new Set(keys);
  const cf = {
    kvs: () => ({
      exists: async (k) => {
        if (kvsThrows) throw new Error("kvs unavailable");
        return set.has(k);
      },
    }),
  };
  const body = code.replace("import cf from 'cloudfront';", "");
  assert.notStrictEqual(body, code, "code must import the cloudfront module");
  // eslint-disable-next-line no-new-func
  return new Function("cf", `${body}\nreturn handler;`)(cf);
}

function req({ uri = "/eu-west-1/v2/styles/Standard/descriptor", headers = {} } = {}) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k] = { value: v };
  return { request: { uri, headers: h, querystring: {} } };
}

const SHOP = "https://shop-a.example.com";

// ---- tile function, allowlist disabled (current behavior) ----

test("tile code without allowlist does not touch KVS and injects the key", async () => {
  const code = tileFunctionCode("eu-west-1", { originAllowlist: false });
  assert.doesNotMatch(code, /cloudfront'|kvs/);
  const handler = new Function(`${code}\nreturn handler;`)();
  const out = await handler(req());
  assert.strictEqual(out.uri, "/v2/styles/Standard/descriptor");
  assert.deepStrictEqual(out.querystring.key, { value: "${ApiKeyValue}" });
});

// ---- tile function, allowlist enabled ----

test("tile code with allowlist forwards an allowlisted Origin with the key injected", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), { keys: [SHOP] });
  const out = await handler(req({ headers: { origin: SHOP } }));
  assert.strictEqual(out.uri, "/v2/styles/Standard/descriptor");
  assert.deepStrictEqual(out.querystring.key, { value: "${ApiKeyValue}" });
});

test("tile code with allowlist rejects an Origin that is not in the KVS", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), { keys: [SHOP] });
  const out = await handler(req({ headers: { origin: "https://evil.example.net" } }));
  assert.strictEqual(out.statusCode, 403);
  assert.strictEqual(out.headers["x-origin-allowlist"].value, "denied");
  assert.strictEqual(out.headers["cache-control"].value, "no-store");
  assert.strictEqual(out.querystring, undefined, "a denial must not carry the API key");
});

test("tile code with allowlist rejects a request with no Origin", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), { keys: [SHOP] });
  const out = await handler(req());
  assert.strictEqual(out.statusCode, 403);
});

test("tile code ignores Sec-Fetch-Site: tiles are always cross-origin", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), { keys: [SHOP] });
  const out = await handler(req({ headers: { "sec-fetch-site": "same-origin" } }));
  assert.strictEqual(out.statusCode, 403);
});

test("Origin matching is case-insensitive (keys are stored lowercase)", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), { keys: [SHOP] });
  const out = await handler(req({ headers: { origin: "https://Shop-A.Example.com" } }));
  assert.strictEqual(out.statusCode, undefined);
});

test("a KVS read failure fails closed", async () => {
  const handler = load(tileFunctionCode("eu-west-1", { originAllowlist: true }), {
    keys: [SHOP],
    kvsThrows: true,
  });
  const out = await handler(req({ headers: { origin: SHOP } }));
  assert.strictEqual(out.statusCode, 403);
});

test("tile code never contains a JS template literal (it is embedded in !Sub)", () => {
  for (const allow of [true, false]) {
    const code = tileFunctionCode("eu-west-1", { originAllowlist: allow });
    // The only ${...} allowed is the !Sub placeholder for the key.
    assert.deepStrictEqual(code.match(/\$\{[^}]*\}/g), ["${ApiKeyValue}"]);
  }
});

// ---- /api function ----

test("api code forwards an allowlisted Origin unchanged", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [SHOP] });
  const event = req({ uri: "/api/suggest", headers: { origin: SHOP } });
  const out = await handler(event);
  assert.strictEqual(out, event.request);
});

test("api code rejects an Origin that is not in the KVS", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [SHOP] });
  const out = await handler(req({ uri: "/api/suggest", headers: { origin: "https://evil.example.net" } }));
  assert.strictEqual(out.statusCode, 403);
  assert.strictEqual(out.headers["x-origin-allowlist"].value, "denied");
});

test("api code allows the same-origin demo page (no Origin, Sec-Fetch-Site: same-origin)", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [] });
  const event = req({ uri: "/api/suggest", headers: { "sec-fetch-site": "same-origin" } });
  assert.strictEqual(await handler(event), event.request);
});

test("api code rejects a request with neither Origin nor same-origin fetch metadata", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [SHOP] });
  for (const headers of [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "none" }]) {
    const out = await handler(req({ uri: "/api/suggest", headers }));
    assert.strictEqual(out.statusCode, 403, JSON.stringify(headers));
  }
});

test("api code checks Origin even when Sec-Fetch-Site claims same-origin", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [SHOP] });
  const out = await handler(
    req({ uri: "/api/suggest", headers: { origin: "https://evil.example.net", "sec-fetch-site": "same-origin" } })
  );
  assert.strictEqual(out.statusCode, 403);
});

test("api code fails closed when the KVS read fails", async () => {
  const handler = load(API_ORIGIN_ALLOWLIST_CODE, { keys: [SHOP], kvsThrows: true });
  const out = await handler(req({ uri: "/api/suggest", headers: { origin: SHOP } }));
  assert.strictEqual(out.statusCode, 403);
});

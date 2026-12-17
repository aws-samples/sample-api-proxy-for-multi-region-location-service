const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  normalizeOrigin,
  parseOriginsFile,
  planChanges,
  toBatches,
  applyPlan,
  MAX_KEYS_PER_UPDATE,
} = require("../scripts/sync-origin-allowlist");

// ---- normalizeOrigin: the KVS key must equal what browsers send in Origin ----

test("normalizeOrigin lowercases and keeps scheme://host", () => {
  assert.strictEqual(normalizeOrigin("HTTPS://Shop-A.Example.com"), "https://shop-a.example.com");
});

test("normalizeOrigin drops the default port (browsers omit it in Origin)", () => {
  assert.strictEqual(normalizeOrigin("https://a.example.com:443"), "https://a.example.com");
  assert.strictEqual(normalizeOrigin("http://localhost:80"), "http://localhost");
});

test("normalizeOrigin keeps a non-default port", () => {
  assert.strictEqual(normalizeOrigin("http://localhost:3000"), "http://localhost:3000");
});

test("normalizeOrigin rejects anything that is not a bare origin", () => {
  for (const bad of [
    "shop-a.example.com", // no scheme
    "https://shop-a.example.com/", // trailing slash
    "https://shop-a.example.com/checkout", // path
    "https://*.example.com", // wildcard (exact match only)
    "null",
    "ftp://a.example.com",
    "https://a.example.com:99999",
    "https://user@a.example.com",
    "https://例子.com", // must be punycode, as browsers send it
    "",
  ]) {
    assert.throws(() => normalizeOrigin(bad), /invalid origin/, bad);
  }
});

// ---- parseOriginsFile ----

test("parseOriginsFile skips blanks and # comments, trims, dedupes after normalizing", () => {
  const { origins, errors } = parseOriginsFile(
    "# storefronts\nhttps://a.example.com\n\n  https://A.example.com:443  \nhttps://b.example.com # main site\n"
  );
  assert.deepStrictEqual(origins, ["https://a.example.com", "https://b.example.com"]);
  assert.deepStrictEqual(errors, []);
});

test("parseOriginsFile reports invalid lines with their line numbers", () => {
  const { origins, errors } = parseOriginsFile("https://a.example.com\nshop.example.com\nhttps://b.example.com/x\n");
  assert.deepStrictEqual(origins, ["https://a.example.com"]);
  assert.deepStrictEqual(
    errors.map((e) => e.line),
    [2, 3]
  );
});

// ---- planChanges / toBatches ----

test("planChanges puts new origins and deletes ones no longer listed", () => {
  const plan = planChanges(
    ["https://a.example.com", "https://c.example.com"],
    ["https://a.example.com", "https://b.example.com"]
  );
  assert.deepStrictEqual(plan, { puts: ["https://c.example.com"], deletes: ["https://b.example.com"] });
});

test("toBatches keeps every UpdateKeys call within the 50-key quota", () => {
  const puts = Array.from({ length: 70 }, (_, i) => `https://p${i}.example.com`);
  const deletes = Array.from({ length: 40 }, (_, i) => `https://d${i}.example.com`);
  const batches = toBatches({ puts, deletes });
  assert.strictEqual(MAX_KEYS_PER_UPDATE, 50);
  for (const b of batches) assert.ok(b.puts.length + b.deletes.length <= 50);
  assert.strictEqual(batches.flatMap((b) => b.puts).length, 70);
  assert.strictEqual(batches.flatMap((b) => b.deletes).length, 40);
  assert.strictEqual(batches.length, 3);
});

// ---- applyPlan: chains the ETag through each UpdateKeys call ----

test("applyPlan reads the ETag once, then chains the ETag each update returns", () => {
  const calls = [];
  let n = 0;
  const run = (args) => {
    calls.push(args);
    if (args[0] === "describe-key-value-store") return { ETag: "E0" };
    n += 1;
    return { ETag: `E${n}` };
  };
  const puts = Array.from({ length: 60 }, (_, i) => `https://p${i}.example.com`);
  applyPlan("arn:kvs", { puts, deletes: ["https://old.example.com"] }, run);

  assert.deepStrictEqual(calls[0], ["describe-key-value-store", "--kvs-arn", "arn:kvs"]);
  const updates = calls.slice(1);
  assert.strictEqual(updates.length, 2);
  const ifMatch = updates.map((a) => a[a.indexOf("--if-match") + 1]);
  assert.deepStrictEqual(ifMatch, ["E0", "E1"]);
  const firstPuts = JSON.parse(updates[0][updates[0].indexOf("--puts") + 1]);
  assert.deepStrictEqual(firstPuts[0], { Key: "https://p0.example.com", Value: "allow" });
});

test("applyPlan omits --puts/--deletes when a batch has none of them", () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return { ETag: "E" };
  };
  applyPlan("arn:kvs", { puts: [], deletes: ["https://old.example.com"] }, run);
  assert.ok(!calls[1].includes("--puts"));
  assert.ok(calls[1].includes("--deletes"));
});

test("applyPlan does nothing when there are no changes", () => {
  const calls = [];
  applyPlan("arn:kvs", { puts: [], deletes: [] }, (a) => calls.push(a));
  assert.strictEqual(calls.length, 0);
});

// ---- the KVS stack ----

test("origin-allowlist stack creates a retained KVS and outputs its ARN", () => {
  const tpl = fs.readFileSync(path.join(__dirname, "..", "infra", "origin-allowlist.yaml"), "utf8");
  assert.match(tpl, /Type: AWS::CloudFront::KeyValueStore/);
  assert.match(tpl, /DeletionPolicy: Retain/);
  assert.match(tpl, /UpdateReplacePolicy: Retain/);
  assert.match(tpl, /Value: !GetAtt OriginAllowlist\.Arn/);
});

// ---- the shipped example file ----

test("config/origins-example.txt parses cleanly and lists at least one origin", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "config", "origins-example.txt"), "utf8");
  const { origins, errors } = parseOriginsFile(text);
  assert.deepStrictEqual(errors, []);
  assert.ok(origins.length > 0);
});

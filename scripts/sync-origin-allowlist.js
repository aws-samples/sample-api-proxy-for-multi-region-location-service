#!/usr/bin/env node
// Sync the edge Origin allowlist (a CloudFront KeyValueStore, see
// infra/origin-allowlist.yaml) with a text file of allowed browser origins.
//
//   node scripts/sync-origin-allowlist.js --kvs-arn <arn> --file config/origins.txt          # dry run
//   node scripts/sync-origin-allowlist.js --kvs-arn <arn> --file config/origins.txt --apply  # write
//
// The file is the source of truth: one origin per line (scheme://host[:port],
// no path), `#` starts a comment. Origins in the store but not in the file are
// DELETED. Uses the AWS CLI v2 (`aws cloudfront-keyvaluestore ...`), which must
// be on PATH with credentials allowed to describe/list/update the store.
//
// UpdateKeys accepts at most 50 keys per call and every call needs the store's
// current ETag, so changes are applied in batches chained by the returned ETag.

const fs = require("fs");
const { execFileSync } = require("child_process");

const MAX_KEYS_PER_UPDATE = 50;
const KEY_VALUE = "allow";

const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const ORIGIN_RE = new RegExp(`^(https?)://(${LABEL}(?:\\.${LABEL})*)(?::(\\d{1,5}))?$`);
const DEFAULT_PORT = { http: "80", https: "443" };

// Return the origin exactly as a browser serializes it in the Origin header
// (lowercase, default port omitted), or throw. Hostnames must be ASCII
// (punycode for IDNs), since that is what browsers send.
function normalizeOrigin(value) {
  const m = ORIGIN_RE.exec(String(value).trim().toLowerCase());
  if (!m) throw new Error(`invalid origin "${value}" (expected scheme://host[:port], no path)`);
  const [, scheme, host, port] = m;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
    throw new Error(`invalid origin "${value}" (port out of range)`);
  }
  const keepPort = port !== undefined && port !== DEFAULT_PORT[scheme];
  return `${scheme}://${host}${keepPort ? `:${port}` : ""}`;
}

function parseOriginsFile(text) {
  const seen = new Set();
  const errors = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const value = raw.replace(/#.*/, "").trim();
    if (!value) return;
    try {
      seen.add(normalizeOrigin(value));
    } catch (e) {
      errors.push({ line: i + 1, value, reason: e.message });
    }
  });
  return { origins: [...seen].sort(), errors };
}

function planChanges(desired, current) {
  const want = new Set(desired);
  const have = new Set(current);
  return {
    puts: desired.filter((o) => !have.has(o)).sort(),
    deletes: current.filter((o) => !want.has(o)).sort(),
  };
}

function toBatches({ puts, deletes }, size = MAX_KEYS_PER_UPDATE) {
  const ops = [...puts.map((k) => ["put", k]), ...deletes.map((k) => ["delete", k])];
  const batches = [];
  for (let i = 0; i < ops.length; i += size) {
    const slice = ops.slice(i, i + size);
    batches.push({
      puts: slice.filter(([t]) => t === "put").map(([, k]) => k),
      deletes: slice.filter(([t]) => t === "delete").map(([, k]) => k),
    });
  }
  return batches;
}

// `run(args)` executes `aws cloudfront-keyvaluestore <args>` and returns parsed
// JSON; injected so the batching/ETag logic is testable without AWS.
function applyPlan(kvsArn, plan, run) {
  const batches = toBatches(plan);
  if (!batches.length) return;
  let etag = run(["describe-key-value-store", "--kvs-arn", kvsArn]).ETag;
  for (const b of batches) {
    const args = ["update-keys", "--kvs-arn", kvsArn, "--if-match", etag];
    if (b.puts.length) args.push("--puts", JSON.stringify(b.puts.map((Key) => ({ Key, Value: KEY_VALUE }))));
    if (b.deletes.length) args.push("--deletes", JSON.stringify(b.deletes.map((Key) => ({ Key }))));
    etag = run(args).ETag;
  }
}

function awsRun(args) {
  const out = execFileSync("aws", ["cloudfront-keyvaluestore", ...args, "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(out);
}

function parseArgs(argv) {
  const opts = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--kvs-arn") opts.kvsArn = argv[++i];
    else if (a === "--file") opts.file = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.kvsArn || !opts.file) {
    throw new Error("usage: sync-origin-allowlist.js --kvs-arn <arn> --file config/origins.txt [--apply]");
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { origins, errors } = parseOriginsFile(fs.readFileSync(opts.file, "utf8"));
  if (errors.length) {
    for (const e of errors) console.error(`${opts.file}:${e.line}: ${e.reason}`);
    process.exit(1);
  }
  // An empty allowlist denies every request (fail closed) - never sync to it by accident.
  if (!origins.length) {
    console.error(`${opts.file} lists no origins; refusing to empty the allowlist`);
    process.exit(1);
  }
  const current = (awsRun(["list-keys", "--kvs-arn", opts.kvsArn]).Items || []).map((i) => i.Key);
  const plan = planChanges(origins, current);
  console.log(`desired ${origins.length}, current ${current.length}: +${plan.puts.length} -${plan.deletes.length}`);
  for (const o of plan.puts) console.log(`  + ${o}`);
  for (const o of plan.deletes) console.log(`  - ${o}`);
  if (!opts.apply) {
    console.log("dry run - re-run with --apply to write these changes");
    return;
  }
  applyPlan(opts.kvsArn, plan, awsRun);
  console.log("applied (edge propagation takes a few seconds)");
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { normalizeOrigin, parseOriginsFile, planChanges, toBatches, applyPlan, MAX_KEYS_PER_UPDATE };

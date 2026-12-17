const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { API_ORIGIN_ALLOWLIST_CODE } = require("../scripts/edge-functions");

const tpl = fs.readFileSync(path.join(__dirname, "..", "infra", "ecs-fargate.yaml"), "utf8");

function indent(code, n) {
  const pad = " ".repeat(n);
  return code
    .split("\n")
    .map((l) => (l ? pad + l : l))
    .join("\n");
}

// The block of the CloudFront cache behavior whose PathPattern is `pattern`.
function behavior(pattern) {
  const start = tpl.indexOf(`- PathPattern: ${pattern}\n`);
  assert.ok(start >= 0, `behavior ${pattern} not found`);
  const next = tpl.indexOf("- PathPattern:", start + 1);
  const end = next >= 0 ? next : tpl.indexOf("\n\n", start);
  return tpl.slice(start, end);
}

test("OriginAllowlistKvsArn is an optional parameter (default empty, KVS ARN shape)", () => {
  assert.match(tpl, /  OriginAllowlistKvsArn:\n    Type: String\n    Default: ""/);
  assert.match(
    tpl,
    /AllowedPattern: "\^\$\|\^arn:aws\(-\[a-z\]\+\)\*:cloudfront::\[0-9\]\{12\}:key-value-store\/\[0-9a-fA-F-\]\{36\}\$"/
  );
  assert.match(tpl, /HasOriginAllowlist: !Not \[!Equals \[!Ref OriginAllowlistKvsArn, ""\]\]/);
});

test("the /api allowlist function exists only when enabled and is associated with the KVS", () => {
  const start = tpl.indexOf("  ApiOriginAllowlistFunction:\n");
  assert.ok(start >= 0, "ApiOriginAllowlistFunction missing");
  const block = tpl.slice(start, tpl.indexOf("\n\n", start));
  assert.match(block, /Type: AWS::CloudFront::Function\n\s+Condition: HasOriginAllowlist/);
  assert.match(block, /Runtime: cloudfront-js-2.0/);
  assert.match(block, /KeyValueStoreAssociations:\n\s+- KeyValueStoreARN: !Ref OriginAllowlistKvsArn/);
  assert.match(block, /AutoPublish: true/);
});

// The YAML copy is hand-maintained; keep it byte-identical to the tested source.
test("the /api allowlist function code matches scripts/edge-functions.js", () => {
  assert.ok(
    tpl.includes(`      FunctionCode: |\n${indent(API_ORIGIN_ALLOWLIST_CODE, 8)}`),
    "infra/ecs-fargate.yaml FunctionCode drifted from API_ORIGIN_ALLOWLIST_CODE"
  );
});

test("only the /api/* behavior runs the allowlist function", () => {
  assert.match(
    behavior("/api/*"),
    /FunctionAssociations: !If\n\s+- HasOriginAllowlist\n\s+- - EventType: viewer-request\n\s+FunctionARN: !GetAtt ApiOriginAllowlistFunction\.FunctionMetadata\.FunctionARN\n\s+- !Ref "AWS::NoValue"/
  );
  // /health must stay reachable for checks; the demo page itself is public.
  assert.doesNotMatch(behavior("/health"), /FunctionAssociations/);
  const def = tpl.slice(tpl.indexOf("DefaultCacheBehavior:"), tpl.indexOf("CacheBehaviors:"));
  assert.doesNotMatch(def, /FunctionAssociations/);
});

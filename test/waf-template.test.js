const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const tpl = fs.readFileSync(path.join(__dirname, "..", "infra", "waf-webacl.yaml"), "utf8");

test("per-IP rate rule is always present", () => {
  assert.match(tpl, /- Name: RateLimitPerIP\n\s+Priority: 0/);
  assert.match(tpl, /AggregateKeyType: IP/);
});

test("per-Origin rate rule is optional: WafOriginRateLimit defaults to 0 (disabled)", () => {
  assert.match(tpl, /  WafOriginRateLimit:\n    Type: Number\n    Default: 0\n    MinValue: 0/);
  assert.match(tpl, /HasOriginRateRule: !Not \[!Equals \[!Ref WafOriginRateLimit, "0"\]\]/);
});

test("per-Origin rule aggregates on the lowercased Origin header and blocks", () => {
  const start = tpl.indexOf("- !If\n");
  assert.ok(start >= 0, "conditional rule missing");
  const block = tpl.slice(start);
  assert.match(block, /^- !If\n\s+- HasOriginRateRule\n\s+- Name: RateLimitPerOrigin\n\s+Priority: 1/);
  assert.match(block, /Block: \{\}/);
  assert.match(block, /Limit: !Ref WafOriginRateLimit/);
  assert.match(
    block,
    /AggregateKeyType: CUSTOM_KEYS\n\s+CustomKeys:\n\s+- Header:\n\s+Name: origin\n\s+TextTransformations:\n\s+- Priority: 0\n\s+Type: LOWERCASE/
  );
  assert.match(block, /MetricName: !Sub "\$\{AWS::StackName\}-ratelimit-origin"/);
  assert.match(block, /- !Ref "AWS::NoValue"/);
});

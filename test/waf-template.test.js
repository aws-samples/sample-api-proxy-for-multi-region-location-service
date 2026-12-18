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
  assert.match(tpl, /  WafOriginRateLimit:\n    Type: String\n    Default: "0"\n/);
  assert.match(tpl, /HasOriginRateRule: !Not \[!Equals \[!Ref WafOriginRateLimit, "0"\]\]/);
});

test("WafOriginRateLimit accepts only 0 or a WAF-valid limit (>= 10)", () => {
  const m = /  WafOriginRateLimit:\n(?:    .*\n)*?    AllowedPattern: "([^"]+)"/.exec(tpl);
  assert.ok(m, "AllowedPattern missing");
  const re = new RegExp(m[1]);
  for (const ok of ["0", "10", "99", "50000", "2000000000"]) assert.ok(re.test(ok), ok);
  for (const bad of ["", "1", "9", "05", "010", "-10", "10.5", " 10", "abc"]) assert.ok(!re.test(bad), bad);
});

test("per-Origin rule action is a parameter that defaults to Count", () => {
  assert.match(tpl, /  WafOriginRateAction:\n    Type: String\n    Default: Count\n    AllowedValues: \[Count, Block\]/);
  assert.match(tpl, /OriginRateBlocks: !Equals \[!Ref WafOriginRateAction, Block\]/);
});

test("per-Origin rule aggregates on the lowercased Origin header with the chosen action", () => {
  const start = tpl.indexOf("- !If\n");
  assert.ok(start >= 0, "conditional rule missing");
  const block = tpl.slice(start);
  assert.match(block, /^- !If\n\s+- HasOriginRateRule\n\s+- Name: RateLimitPerOrigin\n\s+Priority: 1/);
  assert.match(block, /Action: !If \[OriginRateBlocks, \{ Block: \{\} \}, \{ Count: \{\} \}\]/);
  assert.match(block, /Limit: !Ref WafOriginRateLimit/);
  assert.match(
    block,
    /AggregateKeyType: CUSTOM_KEYS\n\s+CustomKeys:\n\s+- Header:\n\s+Name: origin\n\s+TextTransformations:\n\s+- Priority: 0\n\s+Type: LOWERCASE/
  );
  assert.match(block, /MetricName: !Sub "\$\{AWS::StackName\}-ratelimit-origin"/);
  assert.match(block, /- !Ref "AWS::NoValue"/);
});

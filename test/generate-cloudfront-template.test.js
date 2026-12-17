const { test } = require("node:test");
const assert = require("node:assert");
const { buildTemplate, CACHING_DISABLED_POLICY_ID } = require("../scripts/generate-cloudfront-template");

test("generates one origin + behavior + function per region", () => {
  const tpl = buildTemplate(["ap-northeast-1", "eu-west-1"], "location-proxy/api-keys");
  // CloudFront Function per region, each resolving its own region key
  assert.match(tpl, /ApNortheast1AppendKeyFunction/);
  assert.match(tpl, /EuWest1AppendKeyFunction/);
  assert.match(tpl, /SecretString:ap-northeast-1/);
  assert.match(tpl, /SecretString:eu-west-1/);
  // path-prefixed behavior per region
  assert.match(tpl, /PathPattern: \/ap-northeast-1\/\*/);
  assert.match(tpl, /PathPattern: \/eu-west-1\/\*/);
  // origin domain per region
  assert.match(tpl, /maps\.geo\.ap-northeast-1\.amazonaws\.com/);
  assert.match(tpl, /maps\.geo\.eu-west-1\.amazonaws\.com/);
});

test("edge function strips the region path prefix before forwarding", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /request\.uri = request\.uri\.slice\('\/eu-west-1'\.length\);/);
});

test("functions are chained with DependsOn to serialize creation (avoid rate limit)", () => {
  const tpl = buildTemplate(["ap-northeast-1", "eu-west-1", "us-east-1"], "s");
  // first function has no DependsOn; each subsequent one depends on the prior.
  assert.match(tpl, /EuWest1AppendKeyFunction:\n\s+Type: AWS::CloudFront::Function\n\s+DependsOn: ApNortheast1AppendKeyFunction/);
  assert.match(tpl, /UsEast1AppendKeyFunction:\n\s+Type: AWS::CloudFront::Function\n\s+DependsOn: EuWest1AppendKeyFunction/);
  // the first one must NOT carry a DependsOn
  assert.doesNotMatch(tpl, /ApNortheast1AppendKeyFunction:\n\s+Type: AWS::CloudFront::Function\n\s+DependsOn/);
});

test("single region has no DependsOn", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.doesNotMatch(tpl, /DependsOn/);
});

test("DefaultCacheBehavior points at the home region, not regions[0]", () => {
  // regions[0] is eu-west-1, but home is us-east-1 → default must use home.
  const tpl = buildTemplate(["eu-west-1", "us-east-1"], "s", "", "us-east-1");
  const defaultBlock = tpl.slice(
    tpl.indexOf("DefaultCacheBehavior:"),
    tpl.indexOf("CacheBehaviors:")
  );
  assert.match(defaultBlock, /TargetOriginId: UsEast1Origin/);
  assert.match(defaultBlock, /UsEast1AppendKeyFunction/);
  assert.doesNotMatch(defaultBlock, /EuWest1Origin/);
});

test("home region defaults to regions[0] when not specified", () => {
  const tpl = buildTemplate(["eu-west-1", "us-east-1"], "s");
  const defaultBlock = tpl.slice(
    tpl.indexOf("DefaultCacheBehavior:"),
    tpl.indexOf("CacheBehaviors:")
  );
  assert.match(defaultBlock, /TargetOriginId: EuWest1Origin/);
});

test("distribution enables HTTP/2 and HTTP/3 for viewers (default is http1.1)", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /HttpVersion: http2and3/);
});

test("policy suffix makes the account-global origin request policy name unique", () => {
  const tpl = buildTemplate(["eu-west-1"], "s", "ab12cd");
  assert.match(tpl, /Name: !Sub "\$\{AWS::StackName\}-ForwardApiKey-ab12cd"/);
});

test("no suffix keeps the base policy name (backward compatible)", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /Name: !Sub "\$\{AWS::StackName\}-ForwardApiKey"/);
});

// AWS Service Terms §82.4(a): map tiles must not be cached. Every behavior —
// default and per-region — must use the managed CachingDisabled policy, and the
// template must not define a caching policy of its own.
test("every behavior disables caching of ALS map data", () => {
  const tpl = buildTemplate(["ap-northeast-1", "eu-west-1", "us-east-1"], "s", "", "ap-northeast-1");
  const policyIds = [...tpl.matchAll(/CachePolicyId: (\S+)/g)].map((m) => m[1]);
  assert.strictEqual(policyIds.length, 4, "default behavior + one per region");
  for (const id of policyIds) assert.strictEqual(id, CACHING_DISABLED_POLICY_ID);
  assert.doesNotMatch(tpl, /AWS::CloudFront::CachePolicy/);
  assert.doesNotMatch(tpl, /DefaultTTL|MaxTTL|MinTTL/);
  assert.doesNotMatch(tpl, /Compress: true/);
});

test("the API key is still the only query string forwarded to ALS", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /QueryStringBehavior: whitelist\n\s+QueryStrings: \[key\]/);
});

// CloudFront rejects Accept-Encoding in an origin request policy at deploy time
// ("The parameter Headers contains Accept-Encoding that is not allowed."), so
// the policy must forward no headers at all.
test("the origin request policy forwards no headers (Accept-Encoding is rejected by CloudFront)", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /HeadersConfig: \{ HeaderBehavior: none \}/);
  assert.doesNotMatch(tpl, /Accept-Encoding/);
  assert.match(tpl, /CookieBehavior: none/);
});

// ---- optional edge protections (WAF + Origin allowlist) ----

const { tileFunctionCode } = require("../scripts/edge-functions");

function indent(code, n) {
  const pad = " ".repeat(n);
  return code
    .split("\n")
    .map((l) => (l ? pad + l : l))
    .join("\n");
}

test("WebACLArn and OriginAllowlistKvsArn are optional parameters (default empty)", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /\nParameters:\n/);
  assert.match(tpl, /  WebACLArn:\n    Type: String\n    Default: ""/);
  assert.match(tpl, /  OriginAllowlistKvsArn:\n    Type: String\n    Default: ""/);
  // Empty, or exactly the KVS ARN shape CloudFormation requires for the association.
  assert.match(
    tpl,
    /AllowedPattern: "\^\$\|\^arn:aws\(-\[a-z\]\+\)\*:cloudfront::\[0-9\]\{12\}:key-value-store\/\[0-9a-fA-F-\]\{36\}\$"/
  );
  assert.match(tpl, /HasWebACL: !Not \[!Equals \[!Ref WebACLArn, ""\]\]/);
  assert.match(tpl, /HasOriginAllowlist: !Not \[!Equals \[!Ref OriginAllowlistKvsArn, ""\]\]/);
});

test("the distribution attaches the WebACL only when an ARN is supplied", () => {
  const tpl = buildTemplate(["eu-west-1"], "s");
  assert.match(tpl, /WebACLId: !If \[HasWebACL, !Ref WebACLArn, !Ref "AWS::NoValue"\]/);
});

test("every region function associates the KVS only when the allowlist is enabled", () => {
  const regions = ["ap-northeast-1", "eu-west-1"];
  const tpl = buildTemplate(regions, "s");
  const assoc = [
    ...tpl.matchAll(
      /KeyValueStoreAssociations: !If\n\s+- HasOriginAllowlist\n\s+- - KeyValueStoreARN: !Ref OriginAllowlistKvsArn\n\s+- !Ref "AWS::NoValue"/g
    ),
  ];
  assert.strictEqual(assoc.length, regions.length);
});

test("every region function switches between allowlist and plain code", () => {
  const regions = ["ap-northeast-1", "eu-west-1"];
  const tpl = buildTemplate(regions, "s");
  assert.strictEqual([...tpl.matchAll(/FunctionCode: !If\n\s+- HasOriginAllowlist\n/g)].length, regions.length);
  for (const r of regions) {
    assert.ok(tpl.includes(indent(tileFunctionCode(r, { originAllowlist: true }), 12)), `${r} allowlist code`);
    assert.ok(tpl.includes(indent(tileFunctionCode(r, { originAllowlist: false }), 12)), `${r} plain code`);
    // both branches resolve the same region key
    const refs = tpl.match(new RegExp(`SecretString:${r}\\}\\}`, "g"));
    assert.strictEqual(refs.length, 2);
  }
});

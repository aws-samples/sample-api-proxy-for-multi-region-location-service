// CloudFront Function source (cloudfront-js-2.0) shared by the generated tile
// template (scripts/generate-cloudfront-template.js) and the hand-written ECS
// template (infra/ecs-fargate.yaml — a test keeps its copy in sync).
//
// Edge Origin allowlist: the browser-set Origin header must be a key in the
// CloudFront KeyValueStore associated with the function. This blocks OTHER
// WEBSITES from using the tiles/API in their visitors' browsers (browser JS
// cannot forge Origin), and the rejected requests never reach ALS, so they cost
// nothing. It is NOT authentication: a non-browser client can send any Origin.
// Pair it with WAF rate limiting.
//
// The code is embedded in CloudFormation !Sub blocks, so it must not contain a
// JS template literal: the only ${...} is the !Sub placeholder for the key.

// Fail closed: a missing Origin, an unknown Origin and a KVS read error are
// all denied. The x-origin-allowlist header makes the denial identifiable
// (vs. a 403 from WAF or the origin).
const ORIGIN_CHECK = `import cf from 'cloudfront';
const kvs = cf.kvs();

function deny() {
  return {
    statusCode: 403,
    statusDescription: 'Forbidden',
    headers: {
      'cache-control': { value: 'no-store' },
      'x-origin-allowlist': { value: 'denied' }
    }
  };
}

async function originAllowed(request) {
  var origin = request.headers.origin;
  if (!origin || !origin.value) return false;
  try {
    return await kvs.exists(origin.value.toLowerCase());
  } catch (e) {
    return false;
  }
}
`;

// Tile behaviors: strip the /<region> prefix and inject that region's key.
// Tiles are always fetched cross-origin (the tile domain serves no pages), so
// a request without an allowlisted Origin is denied.
function tileFunctionCode(region, { originAllowlist = false } = {}) {
  const forward = `  request.uri = request.uri.slice('/${region}'.length);
  request.querystring['key'] = { value: '\${ApiKeyValue}' };
  return request;
}
`;
  if (!originAllowlist) {
    return `function handler(event) {
  var request = event.request;
${forward}`;
  }
  return `${ORIGIN_CHECK}
async function handler(event) {
  var request = event.request;
  if (!(await originAllowed(request))) return deny();
${forward}`;
}

// /api/* behavior. Browsers omit Origin on same-origin GETs, so the demo page
// served by the same distribution is admitted via Sec-Fetch-Site: same-origin.
// That header is forgeable by scripts — but so is Origin, so this does not
// weaken the check. A cross-origin caller is always checked against the KVS.
const API_ORIGIN_ALLOWLIST_CODE = `${ORIGIN_CHECK}
async function handler(event) {
  var request = event.request;
  if (!request.headers.origin) {
    var site = request.headers['sec-fetch-site'];
    if (site && site.value === 'same-origin') return request;
    return deny();
  }
  if (!(await originAllowed(request))) return deny();
  return request;
}
`;

module.exports = { tileFunctionCode, API_ORIGIN_ALLOWLIST_CODE };

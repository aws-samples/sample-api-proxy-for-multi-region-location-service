const { ALS_SUPPORTED_REGIONS, GRABMAPS_REGIONS } = require("../config/als-regions");
const { parseKeyMap } = require("./keyMap");
const { parseAllowedOrigins } = require("./cors");
const { normalizeLanguage } = require("./mapLanguage");
const { DEFAULT_MAP_LANGUAGE } = require("../config/map-languages");
const { COUNTRY_RESOLVER_MODES } = require("./countryResolver");

// Pure validation of an already-parsed config object. Throws on any problem.
// Both `homeRegion` and `enabledRegions` come from the mapping file (its "*"
// marker and top-level keys respectively) — the single source of truth. So
// homeRegion is guaranteed to be one of enabledRegions by construction; this
// only validates ALS support, the GrabMaps guard, and key coverage.
function validateConfig(cfg) {
  const { homeRegion, routingEnabled, enabledRegions, keyMap } = cfg;

  // The home region comes from the mapping's "*" marker, not an env var — so
  // error messages point operators at the mapping file, not a phantom knob.
  if (!ALS_SUPPORTED_REGIONS.has(homeRegion)) {
    throw new Error(
      `Home region "${homeRegion}" is not an ALS-supported region ` +
        `(it is the region marked "*" in config/country-region-map.json)`
    );
  }

  // The home region is the fallback for every unmapped or unresolved country (and
  // the reverse-geocode region with COUNTRY_RESOLVER=als), so with routing on it
  // needs global coverage — GrabMaps covers Southeast Asia only.
  if (routingEnabled && GRABMAPS_REGIONS.has(homeRegion)) {
    throw new Error(
      `Home region "${homeRegion}" (marked "*" in config/country-region-map.json) is a ` +
        `GrabMaps region and cannot be the global fallback region while ` +
        `MULTI_REGION_ROUTING is on — mark a global-coverage region "*" instead`
    );
  }

  // Every region declared in the mapping must have a non-empty API key. An
  // empty value passes a `.has()` check but 403s at runtime, so reject it here
  // (fail fast) rather than letting a healthy-looking task serve errors.
  for (const region of enabledRegions) {
    if (!keyMap.has(region)) {
      throw new Error(`LOCATION_API_KEYS is missing API key for region "${region}"`);
    }
    if (!String(keyMap.get(region)).trim()) {
      throw new Error(`LOCATION_API_KEYS has an empty API key for region "${region}"`);
    }
  }
  return cfg;
}

// Parse TRUST_PROXY into what Express `set('trust proxy', …)` accepts: a hop
// count (number), a boolean, or the default (FALSE) when unset. Every unhandled
// case fails SAFE to `false`: unset/empty and an UNRECOGNIZED value (e.g. a typo
// like "tw") both default to `false` + a warning. `true` would trust the whole
// X-Forwarded-For chain and make the rate-limiter's client IP spoofable (a
// viewer forges a leftmost entry to dodge the limiter); `false` only makes
// limiting stricter (keys on the ALB IP). Production MUST set the exact hop
// count (CloudFront→ALB = 2) so req.ip is the real, unspoofable client.
function parseTrustProxy(value) {
  if (value === undefined || value === "") return false;
  if (value === "true") return true;
  if (value === "false") return false;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0) return n;
  console.warn(
    `[config] TRUST_PROXY "${value}" is not recognized (expected a non-negative integer, ` +
      `"true", or "false"); defaulting to false so the rate-limiter client IP stays unspoofable`
  );
  return false;
}

// Parse DEFAULT_MAP_LANGUAGE into an ALS label-language code. Unset → "en".
// An unsupported value is a configuration MISTAKE, not something to paper over:
// it would leave every map silently English while the operator believes
// otherwise, so throw at startup and name the offending value.
function parseDefaultMapLanguage(value) {
  if (value === undefined || value === "") return DEFAULT_MAP_LANGUAGE;
  const lang = normalizeLanguage(value);
  if (lang.error) {
    throw new Error(`DEFAULT_MAP_LANGUAGE is invalid: ${lang.error}`);
  }
  return lang.code;
}

// Parse a positive finite numeric setting. Invalid operator input must fail at
// startup rather than silently disabling throttling.
function parsePositiveNumber(name, value, fallback, { integer = false } = {}) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isInteger(parsed))) {
    const kind = integer ? "positive integer" : "positive finite number";
    throw new Error(`${name} must be a ${kind}; received "${value}"`);
  }
  return parsed;
}

// Parse COUNTRY_RESOLVER: how a coordinate becomes a country (see
// src/countryResolver.js). Unset → "local". An unknown value throws at startup,
// like DEFAULT_MAP_LANGUAGE: guessing would quietly change routing accuracy or
// ALS spend, which the operator chose deliberately.
function parseCountryResolver(value) {
  if (value === undefined || value === "") return "local";
  const mode = String(value).trim().toLowerCase();
  if (!COUNTRY_RESOLVER_MODES.includes(mode)) {
    throw new Error(
      `COUNTRY_RESOLVER must be one of ${COUNTRY_RESOLVER_MODES.join(", ")}; received "${value}"`
    );
  }
  return mode;
}

// Read raw config from process.env plus the mapping-derived region set and home
// region ({ regions, homeRegion }), parse, validate, and return it. HOME_REGION
// and the region set are NOT environment variables — the mapping file is the
// single source of truth.
function loadConfig(env = process.env, mapping = {}) {
  const homeRegion = mapping.homeRegion;
  const routingEnabled = String(env.MULTI_REGION_ROUTING).toLowerCase() === "true";
  const enabledRegions = new Set(mapping.regions || []);
  const keyMap = parseKeyMap(env.LOCATION_API_KEYS);
  const mapTileDomain = env.MAP_TILE_DOMAIN;
  if (!mapTileDomain) {
    throw new Error("MAP_TILE_DOMAIN is not set");
  }
  // CORS allowlist (default closed) + baseline per-IP rate limit for /api.
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const rateLimit = {
    ratePerSec: parsePositiveNumber("API_RATE_PER_SEC", env.API_RATE_PER_SEC, 10),
    burst: parsePositiveNumber("API_RATE_BURST", env.API_RATE_BURST, 20, { integer: true }),
  };
  // Express 'trust proxy' setting. Behind CloudFront→ALB the client IP used for
  // rate limiting must be UNSPOOFABLE: a numeric hop count (e.g. 2) makes Express
  // read the IP a fixed number of hops from the right of X-Forwarded-For, so a
  // viewer can't forge a leftmost entry to dodge the limiter. Set TRUST_PROXY=2
  // in the CloudFront+ALB topology. Accepts a non-negative integer,
  // "true"/"false", or defaults to false (fail-safe).
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  // How lat/lng becomes a country for routing and language defaulting.
  const countryResolver = parseCountryResolver(env.COUNTRY_RESOLVER);
  // The reverse-geocode cache this capped was removed (AWS Service Terms §82.4(a)
  // forbids caching SingleUse geocoding results). Say so instead of silently
  // ignoring a value an operator still sets.
  if (env.REVERSE_GEO_CACHE_MAX !== undefined && env.REVERSE_GEO_CACHE_MAX !== "") {
    console.warn(
      "[config] REVERSE_GEO_CACHE_MAX is no longer used: reverse-geocode results are not cached. " +
        "See COUNTRY_RESOLVER."
    );
  }
  // Map label language used when a request supplies neither an explicit language
  // nor a country we have a language for. Validated here (fail fast at startup)
  // rather than per request, so a typo can't silently degrade every map to
  // English at runtime.
  const defaultMapLanguage = parseDefaultMapLanguage(env.DEFAULT_MAP_LANGUAGE);
  const cfg = {
    homeRegion,
    routingEnabled,
    enabledRegions,
    keyMap,
    mapTileDomain,
    allowedOrigins,
    rateLimit,
    trustProxy,
    countryResolver,
    defaultMapLanguage,
  };
  return validateConfig(cfg);
}

module.exports = { validateConfig, loadConfig, parseDefaultMapLanguage, parseCountryResolver };

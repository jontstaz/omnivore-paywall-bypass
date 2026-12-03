"use strict";

function positiveInt(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// Zero is a valid setting for the cooldown (disabled), so it needs its own
// reader rather than positiveInt.
function nonNegativeInt(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function loadConfig(env = process.env) {
  return {
    port: positiveInt(env, "PORT", 3000),
    // Per-provider budget, covering both the response headers and the body.
    timeoutMs: positiveInt(env, "TIMEOUT", 5000),
    // Pages larger than this are treated as a provider failure rather than
    // buffered whole into memory.
    maxBytes: positiveInt(env, "MAX_BYTES", 5 * 1024 * 1024),
    redisUrl: env.REDIS_URL || "redis://redis:6379",
    providers: {
      // The 13ft image's gunicorn listens on 5000, not 8080.
      "13ft": env.LADDER13FT_URL || "http://ladder13ft:5000",
      "ladder-go": env.LADDER_GO_URL || "http://ladder-go:8080",
    },
    // Off by default: without it, targets that resolve to loopback, LAN or
    // other private ranges are refused (see src/url.js).
    allowPrivateTargets: env.ALLOW_PRIVATE_TARGETS === "true",
    // How many webhook runs the history keeps (and the dashboard lists).
    historyLimit: positiveInt(env, "WEBHOOK_HISTORY_SIZE", 500),
    omnivore: {
      apiUrl: env.OMNIVORE_API_URL || "http://omnivore-api:4000/api/graphql",
      apiKey: env.OMNIVORE_API_KEY || "",
      // Empty means the endpoint is open to anything that can reach it.
      webhookSecret: env.WEBHOOK_SECRET || "",
      // Below this the article is assumed to be truncated, not short.
      minContentLength: positiveInt(env, "MIN_CONTENT_LENGTH", 500),
      bypassLabel: env.OMNIVORE_BYPASS_LABEL || "",
      // savePage writes the page back, which fires another PAGE_CREATED;
      // this window is what breaks that loop.
      cooldownSeconds: nonNegativeInt(env, "WEBHOOK_COOLDOWN_SECONDS", 600),
    },
  };
}

module.exports = { loadConfig };

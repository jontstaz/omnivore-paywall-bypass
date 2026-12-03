"use strict";

const { createHash, timingSafeEqual } = require("node:crypto");
const { fetchVia, strategyFor } = require("./providers");
const { injectBaseTag, sanitizeHtml } = require("./sanitize");
const { detectPaywall, textLength } = require("./paywall");
const { isBlocked } = require("./detect");

const COOLDOWN_PREFIX = "webhook:cooldown:";

// Hashing first gives both values the same length, so timingSafeEqual cannot
// leak the secret's length through an exception or an early return.
function secretEquals(expected, provided) {
  const digest = (value) => createHash("sha256").update(String(value)).digest();
  return timingSafeEqual(digest(expected), digest(provided));
}

function providedSecret(req) {
  const header = req.get("x-webhook-secret");
  if (header) return header;

  const auth = req.get("authorization");
  if (auth) return auth.replace(/^Bearer\s+/i, "");

  return typeof req.query.token === "string" ? req.query.token : "";
}

// Omnivore's dispatcher sends { action, userId, page } with no type field, so
// the event type is only implied: a "created" action on a page key is
// PAGE_CREATED. Older builds and third-party senders spell it out instead.
function eventTypeOf(payload) {
  const declared = payload.type || payload.eventType || payload.event || payload.event_type;
  if (declared) return String(declared);
  if (payload.action && payload.page) return `PAGE_${payload.action}`;
  return payload.action ? String(payload.action) : "";
}

// Wedge each known payload shape into one page object: { action, userId, page }
// is what Omnivore sends today; { data: {...} } and { data: { page } } are
// older or proxy-wrapped variants.
function pageOf(payload) {
  if (payload.page && typeof payload.page === "object") return payload.page;

  const data = payload.data;
  if (data && typeof data === "object") {
    if (data.page && typeof data.page === "object") return data.page;
    if (data.article && typeof data.article === "object") return data.article;
    if (data.id || data.slug || data.url) return data;
  }

  if (payload.article && typeof payload.article === "object") return payload.article;
  return null;
}

/**
 * Remembers articles that were just processed. savePage writes the updated
 * page back to Omnivore, which fires another PAGE_CREATED for the same URL;
 * without this the sidecar would keep re-fetching its own writes.
 */
function createCooldown({ cache, seconds }) {
  const local = new Map();

  return {
    async seen(key) {
      if (seconds <= 0) return false;

      const now = Date.now();
      for (const [entry, expires] of local) {
        if (expires <= now) local.delete(entry);
      }
      if (local.has(key)) return true;

      // The shared cache lets replicas and restarts see the same cooldown; the
      // local map above already covers the case where Redis is down.
      if (cache?.isReady) return Boolean(await cache.get(COOLDOWN_PREFIX + key));

      return false;
    },

    async remember(key) {
      if (seconds <= 0) return;
      local.set(key, Date.now() + seconds * 1000);
      if (cache?.isReady) await cache.set(COOLDOWN_PREFIX + key, "1", seconds);
    },
  };
}

function normalizeKey(value) {
  return String(value).trim().toLowerCase().replace(/#.*$/, "");
}

function createWebhook({ config, cache, omnivore, fetchImpl = fetch, log = () => {} }) {
  const { minContentLength, bypassLabel, webhookSecret } = config.omnivore;
  const cooldown = createCooldown({ cache, seconds: config.omnivore.cooldownSeconds });
  const pending = new Set();

  function track(promise) {
    const tracked = promise
      .catch((err) => log(`webhook: failed: ${err.message}`))
      .finally(() => pending.delete(tracked));
    pending.add(tracked);
  }

  /** Wait for the background work; the tests use this, the server never does. */
  async function idle() {
    while (pending.size > 0) await Promise.allSettled([...pending]);
  }

  function authorized(req) {
    if (!webhookSecret) return true;
    const provided = providedSecret(req);
    return provided !== "" && secretEquals(webhookSecret, provided);
  }

  async function processArticle({ id, slug, url }) {
    const keys = [...new Set([url, id, slug].filter(Boolean).map(normalizeKey))];

    for (const key of keys) {
      if (await cooldown.seen(key)) {
        log(`webhook: skipped duplicate ${url || id || slug}`);
        return;
      }
    }
    // Remember before any network work so the write's own webhook is caught
    // even if it arrives while providers are still fetching.
    for (const key of keys) await cooldown.remember(key);

    let article = null;
    if (id || slug) {
      article = await omnivore.getArticle(id || slug);
      if (!article) log(`webhook: no Omnivore article for ${id || slug}, using the webhook URL`);
    }

    const articleUrl = url || article?.url;
    if (!articleUrl) {
      log(`webhook: failed: no URL for ${id || slug}`);
      return;
    }

    const original = article?.content || "";
    const detection = detectPaywall({ url: articleUrl, content: original, minContentLength });

    if (!detection.paywalled) {
      log(`webhook: skipped ${articleUrl} (${detection.reason})`);
      return;
    }

    log(`webhook: paywall detected on ${articleUrl} (${detection.reason})`);

    let html = null;
    let used = null;
    for (const name of strategyFor(articleUrl)) {
      html = await fetchVia(name, config.providers[name], articleUrl, {
        timeoutMs: config.timeoutMs,
        maxBytes: config.maxBytes,
        fetchImpl,
        log,
      });
      if (html) {
        used = name;
        break;
      }
    }

    if (!html) {
      log(`webhook: failed: no provider returned ${articleUrl}`);
      return;
    }

    const page = sanitizeHtml(injectBaseTag(html, articleUrl));
    if (isBlocked(page)) {
      log(`webhook: aborted: ${used} returned a block page for ${articleUrl}`);
      return;
    }

    const bypassedLength = textLength(page);
    // 20% is the point where the difference cannot be boilerplate: a paywall
    // strip adds a byline and a cookie notice, not a fifth of the article.
    const longer = bypassedLength >= detection.textLength * 1.2;
    if (!longer || bypassedLength <= minContentLength) {
      log(
        `webhook: aborted: ${used} gave ${bypassedLength} chars vs ${detection.textLength} already stored for ${articleUrl}`,
      );
      return;
    }

    await omnivore.savePage(articleUrl, page, [bypassLabel]);
    log(`webhook: updated ${articleUrl} via ${used} (${detection.textLength} -> ${bypassedLength} chars)`);
  }

  async function handler(req, res) {
    if (!authorized(req)) {
      log("webhook: rejected request with a bad or missing secret");
      return res.status(401).json({ error: "unauthorized" });
    }

    const payload = req.body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      log("webhook: rejected request without a JSON object body");
      return res.status(400).json({ error: "expected a JSON object" });
    }

    const type = eventTypeOf(payload);
    const page = pageOf(payload);
    const id = page?.id;
    const slug = page?.slug;
    const url = page?.url;

    if (type.toUpperCase() !== "PAGE_CREATED") {
      log(`webhook: ignored ${type || "unknown"} event`);
      return res.status(200).json({ status: "ignored", event: type || null });
    }

    if (!url && !id && !slug) {
      log("webhook: ignored PAGE_CREATED without a page reference");
      return res.status(200).json({ status: "ignored", reason: "no page reference" });
    }

    log(`webhook: accepted PAGE_CREATED ${url || id || slug}`);

    // Answer before doing any work: Omnivore's dispatcher times out quickly and
    // a slow FlareSolverr fetch can take 20 s.
    res.status(202).json({ status: "accepted", url: url || null });
    track(processArticle({ id, slug, url }));
  }

  return { handler, idle, processArticle };
}

module.exports = { createCooldown, createWebhook, eventTypeOf, pageOf, secretEquals };

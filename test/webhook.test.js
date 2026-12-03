"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createMemoryCache } = require("../src/cache");
const { loadConfig } = require("../src/config");

const API = "http://omnivore.test/api/graphql";
const ID = "2f8f3c1e-9a54-4a1b-8f0e-3d0f4b6c7a12";
const URL = "https://www.smh.com.au/politics/federal/budget-2026";

const words = (count) => `<p>${"word ".repeat(count)}</p>`;
const fullHtml = (count = 300) =>
  `<html><head><title>Budget</title></head><body><script>track()</script>${words(count)}</body></html>`;

const truncated = { id: ID, slug: "budget-2026", url: URL, title: "Budget 2026", content: "<p>Teaser only.</p>", wordsCount: 2 };

// Stands in for both the Omnivore GraphQL API and the two providers. Provider
// behaviour is chosen per test through `provider`, so a test can fail one,
// both, or return a block page.
async function startSidecar({ env = {}, article = truncated, provider = () => new Response(fullHtml(), { status: 200 }) } = {}) {
  const config = loadConfig({
    OMNIVORE_API_URL: API,
    MIN_CONTENT_LENGTH: "100",
    OMNIVORE_BYPASS_LABEL: "paywall-bypassed",
    ...env,
  });
  const logs = [];
  const providerCalls = [];
  const saves = [];
  const queries = [];

  const fetchImpl = async (url, init = {}) => {
    if (url === API) {
      const body = JSON.parse(init.body);
      if (body.query.includes("query GetArticle")) {
        queries.push(body.variables);
        return Response.json({
          data: {
            article: article
              ? { __typename: "ArticleSuccess", article }
              : { __typename: "ArticleError", errorCodes: ["NOT_FOUND"] },
          },
        });
      }

      const input = body.variables.input;
      saves.push(input);
      return Response.json({
        data: { savePage: { __typename: "SaveSuccess", url: input.url, clientRequestId: input.clientRequestId } },
      });
    }

    providerCalls.push(url);
    return provider(url);
  };

  const app = createApp({ config, cache: createMemoryCache(), fetchImpl, log: (line) => logs.push(line) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const postTo = (path, body, headers = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  return {
    logs,
    saves,
    queries,
    providerCalls,
    post: (body, headers = {}) => postTo("/webhook/omnivore", body, headers),
    postTo,
    get: (path) => fetch(base + path),
    idle: () => app.webhook.idle(),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// The dispatcher's real payload: { action, userId, [type]: data } with no
// event-type field, so PAGE_CREATED has to be derived from action + page.
const pageCreated = (overrides = {}) => ({
  action: "created",
  userId: "f1b8b4b2-0000-4000-8000-000000000001",
  page: { id: ID, slug: "budget-2026", url: URL, title: "Budget 2026", ...overrides },
});

test("accepts a PAGE_CREATED event and overwrites the truncated article", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  const res = await app.post(pageCreated());
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { status: "accepted", url: URL });

  await app.idle();

  assert.equal(app.saves.length, 1);
  const [input] = app.saves;
  assert.equal(input.url, URL);
  assert.equal(input.source, "api");
  assert.match(input.originalContent, /word word word/);
  assert.doesNotMatch(input.originalContent, /track\(\)/, "scripts are stripped before saving");
  assert.match(input.originalContent, new RegExp(`<base href="${URL}">`));
  assert.deepEqual(input.labels, [{ name: "paywall-bypassed" }]);

  assert.match(app.providerCalls[0], /^http:\/\/ladder13ft:5000\/https:\/\/www\.smh\.com\.au\//);
  assert.ok(app.logs.some((line) => /paywall detected/.test(line)));
  assert.ok(app.logs.some((line) => /updated .* via 13ft \(12 -> \d+ chars\)/.test(line)));
});

test("ignores every event that is not a page creation", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  for (const body of [
    { action: "updated", userId: "u", page: { id: ID, url: URL } },
    { action: "archived", userId: "u", page: { id: ID, url: URL } },
    { type: "PAGE_DELETED", page: { id: ID, url: URL } },
    { eventType: "page_deleted", data: { id: ID, url: URL } },
    { action: "created", userId: "u" },
  ]) {
    const res = await app.post(body);
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal((await res.json()).status, "ignored");
  }

  await app.idle();
  assert.equal(app.queries.length, 0);
  assert.equal(app.saves.length, 0);
});

test("accepts declared event types and older data-wrapped shapes", async (t) => {
  for (const body of [
    { type: "PAGE_CREATED", page: { id: ID, url: URL } },
    { type: "page_created", data: { page: { id: ID, url: URL } } },
    { type: "PAGE_CREATED", data: { id: ID, url: URL } },
    { eventType: "PAGE_CREATED", article: { id: ID, url: URL } },
  ]) {
    const app = await startSidecar();
    t.after(app.close);

    const res = await app.post(body);
    assert.equal(res.status, 202, JSON.stringify(body));
    await app.idle();
    assert.equal(app.saves.length, 1, JSON.stringify(body));
  }
});

test("skips articles that are already complete", async (t) => {
  const app = await startSidecar({ article: { ...truncated, content: words(400) } });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  assert.equal(app.providerCalls.length, 0);
  assert.equal(app.saves.length, 0);
  assert.ok(app.logs.some((line) => /skipped .*full article/.test(line)));
});

test("keeps going from the webhook URL when Omnivore returns NOT_FOUND", async (t) => {
  const app = await startSidecar({ article: null });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  assert.equal(app.saves.length, 1);
  assert.ok(app.logs.some((line) => /no Omnivore article for .* using the webhook URL/.test(line)));
});

test("deduplicates events for the same article", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();
  await app.post(pageCreated());
  await app.post(pageCreated({ id: "f1b8b4b2-0000-4000-8000-00000000000f" }));
  await app.idle();

  assert.equal(app.providerCalls.length, 1);
  assert.equal(app.saves.length, 1);
  assert.ok(app.logs.some((line) => /skipped duplicate/.test(line)));
});

test("the cooldown expires, so a later save is processed again", async (t) => {
  const app = await startSidecar({ env: { WEBHOOK_COOLDOWN_SECONDS: "1" } });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();
  assert.equal(app.saves.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  await app.post(pageCreated());
  await app.idle();
  assert.equal(app.saves.length, 2);
});

test("aborts when the bypassed content is not meaningfully longer", async (t) => {
  // Already long, but it stops at a paywall phrase, so a bypass is attempted.
  const article = { ...truncated, content: `${words(120)}<div class="offer">Already a subscriber?</div>` };
  const app = await startSidecar({ article, provider: () => new Response(fullHtml(130), { status: 200 }) });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  assert.equal(app.providerCalls.length, 1);
  assert.equal(app.saves.length, 0);
  assert.ok(app.logs.some((line) => /aborted: 13ft gave \d+ chars/.test(line)));
});

test("aborts when no provider returns the article", async (t) => {
  const app = await startSidecar({
    provider: async () => new Response("<title>Just a moment...</title><body>Checking your browser</body>", { status: 200 }),
  });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  assert.equal(app.providerCalls.length, 2, "both providers were tried");
  assert.equal(app.saves.length, 0);
  assert.ok(app.logs.some((line) => /failed: no provider returned/.test(line)));
});

test("tries ladder-go when 13ft fails", async (t) => {
  const app = await startSidecar({
    provider: (url) => {
      if (url.includes("ladder13ft")) {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      }
      return new Response(fullHtml(), { status: 200 });
    },
  });
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  assert.equal(app.providerCalls.length, 2);
  assert.equal(app.saves.length, 1);
  assert.ok(app.logs.some((line) => /updated .* via ladder-go/.test(line)));
});

test("checks the shared secret in the query, Authorization and X-Webhook-Secret", async (t) => {
  const app = await startSidecar({ env: { WEBHOOK_SECRET: "s3cret" } });
  t.after(app.close);

  const accepted = await Promise.all([
    app.post(pageCreated(), { authorization: "s3cret" }),
    app.post(pageCreated(), { authorization: "Bearer s3cret" }),
    app.post(pageCreated(), { "x-webhook-secret": "s3cret" }),
  ]);
  for (const res of accepted) assert.equal(res.status, 202, await res.text());

  const viaQuery = await app.postTo("/webhook/omnivore?token=s3cret", pageCreated());
  assert.equal(viaQuery.status, 202);

  for (const [headers, path] of [
    [{}, "/webhook/omnivore"],
    [{ authorization: "wrong" }, "/webhook/omnivore"],
    [{ "x-webhook-secret": "S3CRET" }, "/webhook/omnivore"],
    [{}, "/webhook/omnivore?token=nope"],
  ]) {
    const res = await app.postTo(path, pageCreated(), headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  }

  await app.idle();
  assert.equal(app.saves.length, 1, "every accepted event was for the same article, so one save");
});

test("rejects a webhook with no page reference and malformed JSON", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  const empty = await app.post({ action: "created", userId: "u", page: {} });
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).reason, "no page reference");

  const broken = await app.post("{not json");
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: "invalid JSON" });

  const array = await app.post([1, 2]);
  assert.equal(array.status, 400);
  await app.idle();
  assert.equal(app.saves.length, 0);
});

test("journal and dashboard show the run, its provider and its sizes", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  await app.post(pageCreated());
  await app.idle();

  const { totals, entries } = await (await app.get("/api/webhook/history")).json();

  assert.equal(entries.length, 1);
  const [run] = entries;
  assert.equal(run.outcome, "updated");
  assert.equal(run.url, URL);
  assert.equal(run.title, "Budget 2026");
  assert.equal(run.provider, "13ft");
  assert.equal(run.paywalled, true);
  assert.equal(run.originalChars, 12);
  assert.ok(run.finalChars > 500);
  assert.equal(run.bytesAdded, run.finalChars - 12);
  assert.ok(run.durationMs >= 0);

  assert.equal(totals.total, 1);
  assert.equal(totals.updated, 1);
  assert.equal(totals.success_rate, 1);
  assert.equal(totals.providers["13ft"], 1);
  assert.equal(totals.chars_added, run.bytesAdded);

  const page = await app.get("/history");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Webhook history/);
  assert.match(html, /Budget 2026/);
  assert.match(html, /badge-updated/);
  assert.match(html, /13ft/);
});

test("the dashboard filters by outcome and survives an empty journal", async (t) => {
  const app = await startSidecar();
  t.after(app.close);

  const empty = await (await app.get("/history")).text();
  assert.match(empty, /No webhook traffic yet/);

  await app.post(pageCreated());
  await app.idle();
  await app.post(pageCreated());
  await app.idle();

  const duplicates = await (await app.get("/history?outcome=duplicate")).text();
  assert.match(duplicates, /Duplicate/);
  assert.doesNotMatch(duplicates, /class="badge badge-updated"/, "filtered view only shows duplicates");
  assert.match(duplicates, /class="badge badge-duplicate"/);

  const { totals } = await (await app.get("/api/webhook/history?limit=1")).json();
  assert.equal(totals.total, 2);
  assert.equal(totals.duplicate, 1);
});

test("rejected and ignored requests are journaled honestly", async (t) => {
  const app = await startSidecar({ env: { WEBHOOK_SECRET: "s3cret" } });
  t.after(app.close);

  await app.post(pageCreated(), { authorization: "wrong" });
  // Correctly signed, but not a page creation: ignored before any work, and
  // deliberately absent from the journal.
  await app.post({ action: "updated", userId: "u", page: { id: ID, url: URL } }, { authorization: "s3cret" });
  await app.idle();

  const { totals, entries } = await (await app.get("/api/webhook/history")).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, "unauthorized");
  assert.equal(totals.unauthorized, 1);
  assert.equal(totals.handled, 0);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHistory } = require("../src/history");
const { createMemoryCache } = require("../src/cache");

const entry = (overrides = {}) => ({
  outcome: "updated",
  reason: "content replaced",
  url: "https://example.com/a",
  id: "id-a",
  provider: "13ft",
  paywalled: true,
  originalChars: 900,
  finalChars: 4000,
  bytesAdded: 3100,
  durationMs: 250,
  ...overrides,
});

test("keeps the newest runs first and trims to the limit", async () => {
  const history = createHistory({ limit: 3 });

  await history.add(entry({ url: "https://example.com/1" }));
  await history.add(entry({ url: "https://example.com/2" }));
  await history.add(entry({ url: "https://example.com/3" }));
  await history.add(entry({ url: "https://example.com/4" }));

  const rows = await history.list(10);
  assert.deepEqual(rows.map((row) => row.url), [
    "https://example.com/4",
    "https://example.com/3",
    "https://example.com/2",
  ]);
  assert.match(rows[0].at, /^\d{4}-\d{2}-\d{2}T/);
});

test("totals separate outcomes and only count handled runs for the rate", async () => {
  const history = createHistory({ limit: 50 });

  await history.add(entry());
  await history.add(entry());
  await history.add(entry({ outcome: "skipped", paywalled: false, bytesAdded: null, originalChars: 4000 }));
  await history.add(entry({ outcome: "duplicate", paywalled: false, bytesAdded: null }));
  await history.add(entry({ outcome: "failed", provider: null, paywalled: false, bytesAdded: null }));
  await history.add(entry({ outcome: "aborted", provider: "ladder-go", paywalled: true, bytesAdded: null }));

  const totals = await history.totals();

  assert.equal(totals.total, 6);
  assert.equal(totals.updated, 2);
  assert.equal(totals.skipped, 1);
  assert.equal(totals.failed, 1);
  assert.equal(totals.aborted, 1);
  assert.equal(totals.duplicate, 1);
  assert.equal(totals.paywall_detected, 3);
  assert.equal(totals.chars_added, 6200);
  assert.equal(totals.providers["13ft"], 4);
  assert.equal(totals.providers["ladder-go"], 1);
  assert.equal(totals.handled, 5, "duplicates never reach a provider");
  assert.equal(totals.success_rate, 0.4);
  assert.equal(totals.avg_duration_ms, 250);
});

test("activity buckets the last hours and marks the updated ones", async () => {
  const now = Date.parse("2026-12-03T12:30:00Z");
  const history = createHistory({ now: () => now });

  await history.add(entry({ at: "2026-12-03T12:10:00Z" }));
  await history.add(entry({ at: "2026-12-03T11:10:00Z", outcome: "skipped" }));
  await history.add(entry({ at: "2026-12-03T10:05:00Z" }));
  await history.add(entry({ at: "2026-12-01T10:00:00Z" }));

  const buckets = await history.activity(4);

  assert.equal(buckets.length, 4);
  assert.deepEqual(buckets.map((bucket) => bucket.count), [0, 1, 1, 1]);
  assert.deepEqual(buckets.map((bucket) => bucket.updated), [0, 1, 0, 1]);
});

test("reads the journal back from Redis when it is available", async () => {
  const cache = createMemoryCache();
  const first = createHistory({ cache, limit: 10 });
  await first.add(entry({ url: "https://example.com/from-redis" }));

  // A second instance shares the same cache, like a restarted container.
  const second = createHistory({ cache, limit: 10 });
  const rows = await second.list(5);
  assert.equal(rows[0].url, "https://example.com/from-redis");

  const totals = await second.totals();
  assert.equal(totals.total, 1);
  assert.equal(totals.updated, 1);
});

test("a dead cache falls back to the in-process copy", async () => {
  const dead = {
    isReady: false,
    lpush: async () => null,
    ltrim: async () => null,
    lrange: async () => null,
    hincrby: async () => null,
    hgetall: async () => null,
  };
  const history = createHistory({ cache: dead });

  await history.add(entry());
  assert.equal((await history.list()).length, 1);
  assert.equal((await history.totals()).total, 1);
});

test("unauthorized requests are counted but not treated as handled runs", async () => {
  const history = createHistory({});
  await history.add({ outcome: "unauthorized", reason: "bad secret", durationMs: 0 });

  const totals = await history.totals();
  assert.equal(totals.total, 1);
  assert.equal(totals.unauthorized, 1);
  assert.equal(totals.handled, 0);
  assert.equal(totals.success_rate, 0);
});

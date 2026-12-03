"use strict";

const HISTORY_KEY = "webhook:history";
const STATS_KEY = "webhook:stats";
const DEFAULT_LIMIT = 500;

function createHistory({ cache, limit = DEFAULT_LIMIT, now = () => Date.now() } = {}) {
  const local = [];
  const localStats = {};

  function bump(field, by = 1) {
    localStats[field] = (localStats[field] || 0) + by;
  }

  async function add(entry) {
    const record = { ...entry, at: entry.at || new Date(now()).toISOString() };

    local.unshift(record);
    if (local.length > limit) local.length = limit;

    const fields = [["total", 1], [`outcome:${record.outcome}`, 1]];
    if (record.provider) fields.push([`provider:${record.provider}`, 1]);
    if (record.paywalled) fields.push(["paywall_detected", 1]);
    if (Number(record.durationMs)) fields.push(["duration_ms", Number(record.durationMs)]);
    if (Number(record.bytesAdded)) fields.push(["chars_added", Number(record.bytesAdded)]);

    for (const [field, by] of fields) bump(field, by);

    if (!cache?.isReady) return;

    try {
      await cache.lpush(HISTORY_KEY, JSON.stringify(record));
      await cache.ltrim(HISTORY_KEY, 0, limit - 1);
      for (const [field, by] of fields) await cache.hincrby(STATS_KEY, field, by);
    } catch {
      // Losing a metric must never fail a webhook; the local copy still shows
      // up in this process's dashboard.
    }
  }

  async function list(count = 50) {
    if (cache?.isReady) {
      const raw = await cache.lrange(HISTORY_KEY, 0, Math.max(0, count - 1));
      if (Array.isArray(raw) && raw.length > 0) {
        return raw.map((item) => {
          try {
            return JSON.parse(item);
          } catch {
            return null;
          }
        }).filter(Boolean);
      }
    }
    return local.slice(0, count);
  }

  async function totals() {
    const counters = { ...localStats };

    if (cache?.isReady) {
      const stored = await cache.hgetall(STATS_KEY);
      if (stored && Object.keys(stored).length > 0) {
        for (const [field, value] of Object.entries(stored)) counters[field] = Number(value) || 0;
      }
    }

    const outcome = (name) => counters[`outcome:${name}`] || 0;
    const total = counters.total || 0;
    const handled = total - outcome("duplicate") - outcome("unauthorized");
    const updated = outcome("updated");

    return {
      total,
      handled,
      updated,
      skipped: outcome("skipped"),
      aborted: outcome("aborted"),
      failed: outcome("failed"),
      duplicate: outcome("duplicate"),
      unauthorized: outcome("unauthorized"),
      paywall_detected: counters.paywall_detected || 0,
      chars_added: counters.chars_added || 0,
      avg_duration_ms: total > 0 ? Math.round((counters.duration_ms || 0) / total) : 0,
      // Duplicates are skipped before any provider runs, so counting them
      // would understate how often a repair actually succeeded.
      success_rate: handled > 0 ? updated / handled : 0,
      providers: {
        "13ft": counters["provider:13ft"] || 0,
        "ladder-go": counters["provider:ladder-go"] || 0,
      },
    };
  }

  /** Per-hour counts for the last `hours` hours, oldest first. */
  async function activity(hours = 24) {
    const entries = await list(limit);
    const nowMs = now();
    const buckets = new Array(hours).fill(0);
    const updated = new Array(hours).fill(0);

    for (const entry of entries) {
      const age = Math.floor((nowMs - Date.parse(entry.at)) / 3_600_000);
      if (!Number.isFinite(age) || age < 0 || age >= hours) continue;
      const index = hours - 1 - age;
      buckets[index] += 1;
      if (entry.outcome === "updated") updated[index] += 1;
    }

    const start = new Date(nowMs - (hours - 1) * 3_600_000);
    start.setMinutes(0, 0, 0);

    return buckets.map((count, index) => ({
      hour: new Date(start.getTime() + index * 3_600_000).toISOString(),
      count,
      updated: updated[index],
    }));
  }

  return { add, activity, list, totals, HISTORY_KEY, STATS_KEY };
}

module.exports = { createHistory, DEFAULT_LIMIT, HISTORY_KEY, STATS_KEY };

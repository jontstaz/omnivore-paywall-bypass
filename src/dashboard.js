"use strict";

const { escapeHtml } = require("./sanitize");

const OUTCOME_LABELS = {
  updated: "Updated",
  skipped: "Skipped",
  aborted: "Aborted",
  failed: "Failed",
  duplicate: "Duplicate",
  unauthorized: "Unauthorized",
};

function number(value) {
  return String(Math.round(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function compact(value) {
  const count = Number(value) || 0;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 10_000) return `${Math.round(count / 1000)}k`;
  return number(count);
}

function duration(ms) {
  const value = Number(ms) || 0;
  if (value <= 0) return "—";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

function relative(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

function clock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function articleLabel(entry) {
  if (entry.title) return entry.title;
  try {
    const url = new URL(entry.url);
    return url.pathname.length > 1 ? url.pathname.slice(1) : url.hostname;
  } catch {
    // Rejected or URL-less events still deserve a row, just not a fake title.
    return entry.id ? `Page ${String(entry.id).slice(0, 8)}` : "—";
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function badge(outcome) {
  const label = OUTCOME_LABELS[outcome] || outcome || "unknown";
  return `<span class="badge badge-${escapeHtml(outcome || "unknown")}">${escapeHtml(label)}</span>`;
}

function chars(row) {
  if (row.outcome === "updated" && row.originalChars != null) {
    return `${compact(row.originalChars)} → ${compact(row.finalChars)}`;
  }
  if (row.originalChars != null) return compact(row.originalChars);
  return "—";
}

function activityChart(buckets) {
  const peak = Math.max(1, ...buckets.map((bucket) => bucket.count));
  const bars = buckets
    .map((bucket) => {
      const height = Math.round((bucket.count / peak) * 100);
      const updatedHeight = bucket.count > 0 ? Math.round((bucket.updated / bucket.count) * height) : 0;
      const label = `${clock(bucket.hour).slice(11, 16)} — ${bucket.count} webhook${bucket.count === 1 ? "" : "s"}, ${bucket.updated} updated`;
      return `<div class="bar-cell" title="${escapeHtml(label)}">
        <div class="bar-track">
          <div class="bar-total" style="height:${height}%"></div>
          <div class="bar-updated" style="height:${updatedHeight}%"></div>
        </div>
      </div>`;
    })
    .join("");

  const ticks = buckets
    .map((bucket, index) =>
      index % 6 === 0
        ? `<span style="left:${(index / buckets.length) * 100}%">${clock(bucket.hour).slice(11, 16)}</span>`
        : "",
    )
    .join("");

  return `<div class="chart">
    <div class="bars">${bars}</div>
    <div class="ticks">${ticks}</div>
  </div>`;
}

function createDashboardRenderer() {
  return function renderDashboard({ totals, entries = [], activity = [], filter = "all", limit = entries.length }) {
    const visible = filter === "all" ? entries : entries.filter((entry) => entry.outcome === filter);
    const filters = ["all", "updated", "skipped", "aborted", "failed", "duplicate"];

    const filterLinks = filters
      .map((name) => {
        const active = name === filter ? ' class="active"' : "";
        const label = name === "all" ? "All" : OUTCOME_LABELS[name] || name;
        return `<a href="/history${name === "all" ? "" : `?outcome=${name}`}"${active}>${label}${
          name === "all" ? "" : ` <span class="count">${entries.filter((entry) => entry.outcome === name).length}</span>`
        }</a>`;
      })
      .join("");

    const rows = visible
      .map((entry) => {
        const title = escapeHtml(articleLabel(entry));
        const host = escapeHtml(hostOf(entry.url));
        const href = entry.url ? ` href="${escapeHtml(entry.url)}" target="_blank" rel="noreferrer noopener"` : "";
        const delta =
          entry.outcome === "updated" && Number(entry.bytesAdded) > 0
            ? `<span class="delta">+${compact(entry.bytesAdded)}</span>`
            : "";

        return `<tr>
          <td data-label="When" class="when"><span title="${escapeHtml(clock(entry.at))}">${escapeHtml(relative(entry.at))}</span></td>
          <td data-label="Article" class="article">
            <a${href}>${title}</a>
            <span class="meta">${host}${entry.id ? ` · ${escapeHtml(String(entry.id).slice(0, 8))}` : ""}</span>
          </td>
          <td data-label="Outcome">${badge(entry.outcome)}</td>
          <td data-label="Provider" class="mono">${entry.provider ? escapeHtml(entry.provider) : "—"}</td>
          <td data-label="Chars" class="mono nums">${chars(entry)}${delta}</td>
          <td data-label="Time" class="mono nums">${escapeHtml(duration(entry.durationMs))}</td>
          <td data-label="Reason" class="reason">${escapeHtml(entry.reason || "")}</td>
        </tr>`;
      })
      .join("");

    const body =
      visible.length > 0
        ? `<div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Article</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Chars</th>
                  <th scope="col">Time</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`
        : `<div class="empty">
            <p class="empty-title">${entries.length === 0 ? "No webhook traffic yet." : "Nothing matches this filter."}</p>
            <p>Save a paywalled article in Omnivore; the run appears here within a second of the webhook
            landing.${entries.length === 0 ? "" : ' <a href="/history">Show all runs</a>.'}</p>
          </div>`;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Webhook history — paywall sidecar</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    :root {
      --bg-canvas: #101012;
      --bg-surface: #17171b;
      --bg-subtle: #1e1e24;
      --fg-primary: #f4f4f5;
      --fg-secondary: #a8a8b2;
      --fg-muted: #8b8b96;
      --border-hairline: #2a2a31;
      --accent: #f59e0b;
      --accent-fg: #101012;
      --state-bad: #fca5a5;
      color-scheme: dark;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg-canvas); }
    body {
      color: var(--fg-primary);
      font: 15px/1.55 ui-sans-serif, -apple-system, "Segoe UI", Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .mono, .nums, time, td.when { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .nums { font-variant-numeric: tabular-nums; }
    a { color: var(--fg-primary); text-decoration: none; }
    a:hover { text-decoration: underline; text-underline-offset: 2px; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

    .wrap { max-width: 76rem; margin: 0 auto; padding: 0 clamp(1rem, 3vw, 2.5rem) 4rem; }

    header.top {
      display: flex; align-items: baseline; justify-content: space-between;
      gap: 1.5rem; flex-wrap: wrap;
      padding: 2rem 0 1.25rem;
    }
    header.top h1 {
      margin: 0; font-size: 1.375rem; font-weight: 600;
      letter-spacing: -0.02em; line-height: 1.2;
    }
    header.top .sub { color: var(--fg-secondary); font-size: 13px; margin-top: 0.35rem; }
    nav.top { display: flex; gap: 1.25rem; font-size: 13px; color: var(--fg-secondary); }
    nav.top a { color: var(--fg-secondary); }
    nav.top a[aria-current="page"] { color: var(--fg-primary); }

    .stats {
      display: grid; grid-template-columns: repeat(6, minmax(0, 1fr));
      border-top: 1px solid var(--border-hairline);
      border-bottom: 1px solid var(--border-hairline);
    }
    .stat { padding: 1.1rem 1rem 1.15rem; border-left: 1px solid var(--border-hairline); }
    .stat:first-child { border-left: 0; padding-left: 0; }
    .stat .label {
      display: block; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase;
      color: var(--fg-muted); margin-bottom: 0.4rem;
    }
    .stat .value {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      font-size: 1.5rem; line-height: 1.1; letter-spacing: -0.02em;
    }
    .stat .value small { font-size: 0.8rem; color: var(--fg-muted); letter-spacing: 0; }
    .stat .note { display: block; font-size: 12px; color: var(--fg-muted); margin-top: 0.3rem; }
    .stat .value.accent { color: var(--accent); }
    .stat .value.bad { color: var(--state-bad); }

    section { padding-top: 2rem; }
    .section-head {
      display: flex; align-items: baseline; justify-content: space-between;
      gap: 1rem; flex-wrap: wrap; margin-bottom: 0.9rem;
    }
    h2 {
      margin: 0; font-size: 11px; font-weight: 600; letter-spacing: 0.08em;
      text-transform: uppercase; color: var(--fg-muted);
    }
    .legend { display: flex; gap: 1rem; font-size: 12px; color: var(--fg-muted); }
    .legend span { display: inline-flex; align-items: center; gap: 0.4rem; }
    .swatch { width: 8px; height: 8px; border-radius: 2px; display: inline-block; }

    .chart { padding-top: 0.4rem; }
    .bars { display: flex; align-items: flex-end; gap: 2px; height: 88px; }
    .bar-cell { flex: 1 1 0; height: 100%; display: flex; align-items: flex-end; min-width: 0; }
    .bar-track { position: relative; width: 100%; height: 100%; }
    .bar-total { position: absolute; bottom: 0; left: 0; right: 0; background: #34343d; border-radius: 1px 1px 0 0; }
    .bar-updated { position: absolute; bottom: 0; left: 0; right: 0; background: var(--accent); border-radius: 1px 1px 0 0; }
    .ticks { position: relative; height: 1.2rem; margin-top: 0.4rem; border-top: 1px solid var(--border-hairline); }
    .ticks span {
      position: absolute; top: 0.3rem; transform: translateX(-50%);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--fg-muted);
    }

    .filters { display: flex; gap: 0.35rem; flex-wrap: wrap; margin-bottom: 0.9rem; }
    .filters a {
      font-size: 12px; padding: 0.3rem 0.6rem; border: 1px solid var(--border-hairline);
      border-radius: 3px; color: var(--fg-secondary); min-height: 28px; display: inline-flex; align-items: center;
      transition: background-color 120ms cubic-bezier(0.22, 1, 0.36, 1), color 120ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .filters a:hover { background: var(--bg-subtle); text-decoration: none; }
    .filters a.active { background: var(--bg-subtle); color: var(--fg-primary); border-color: #3a3a44; }
    .filters .count { color: var(--fg-muted); font-variant-numeric: tabular-nums; }

    .table-wrap { border-top: 1px solid var(--border-hairline); }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    thead th {
      text-align: left; font-size: 10.5px; letter-spacing: 0.08em; text-transform: uppercase;
      color: var(--fg-muted); font-weight: 600; padding: 0.55rem 0.75rem;
      background: var(--bg-surface); border-bottom: 1px solid var(--border-hairline);
      position: sticky; top: 0;
    }
    thead th:first-child, tbody td:first-child { padding-left: 0; }
    thead th:last-child, tbody td:last-child { padding-right: 0; }
    tbody td { padding: 0.7rem 0.75rem; border-bottom: 1px solid var(--border-hairline); vertical-align: top; }
    tbody tr { transition: background-color 120ms cubic-bezier(0.22, 1, 0.36, 1); }
    tbody tr:hover { background: var(--bg-subtle); }
    td.when { color: var(--fg-secondary); white-space: nowrap; font-size: 12.5px; }
    td.article a { display: block; font-weight: 500; overflow-wrap: anywhere; }
    td.article .meta { display: block; color: var(--fg-muted); font-size: 12px; margin-top: 0.15rem; }
    td.reason { color: var(--fg-secondary); font-size: 12.5px; max-width: 22ch; }
    td.mono { white-space: nowrap; font-size: 12.5px; color: var(--fg-secondary); }
    .delta { color: var(--accent); margin-left: 0.4rem; }

    .badge {
      display: inline-block; padding: 0.1rem 0.45rem; border-radius: 3px;
      font-size: 11px; letter-spacing: 0.02em; border: 1px solid var(--border-hairline);
      color: var(--fg-secondary); background: var(--bg-surface); white-space: nowrap;
    }
    .badge-updated { color: var(--accent); border-color: #4a3a1c; background: #1d1810; }
    .badge-failed, .badge-aborted { color: var(--state-bad); border-color: #4b2b2b; background: #1c1414; }
    .badge-duplicate { color: var(--fg-muted); }
    .badge-unauthorized { color: var(--state-bad); }

    .empty { border-top: 1px solid var(--border-hairline); padding: 2.5rem 0 1rem; }
    .empty-title { margin: 0 0 0.4rem; font-size: 15px; }
    .empty p { margin: 0.2rem 0; color: var(--fg-secondary); max-width: 60ch; }
    .empty a { color: var(--accent); text-decoration: underline; }

    footer { margin-top: 2.5rem; padding-top: 1rem; border-top: 1px solid var(--border-hairline); }
    footer p { margin: 0; font-size: 12px; color: var(--fg-muted); }
    footer a { color: var(--fg-secondary); }

    @media (max-width: 900px) {
      .stats { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .stat:nth-child(4) { border-left: 0; padding-left: 0; }
      .stat:nth-child(n+4) { border-top: 1px solid var(--border-hairline); }
    }
    @media (max-width: 720px) {
      .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .stat:nth-child(odd) { border-left: 0; padding-left: 0; }
      .stat:nth-child(n+3) { border-top: 1px solid var(--border-hairline); }
      .table-wrap { border-top: 0; }
      table, thead, tbody, tr, td { display: block; }
      thead { display: none; }
      tbody tr {
        border-top: 1px solid var(--border-hairline);
        padding: 0.85rem 0;
      }
      tbody td { border: 0; padding: 0.15rem 0; }
      tbody td:empty { display: none; }
      td.reason { max-width: none; }
      td[data-label]::before {
        content: attr(data-label) " ";
        display: inline-block; min-width: 4.5rem;
        font-size: 10.5px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--fg-muted);
      }
      td.article a { display: inline; }
      td.article .meta { display: inline; margin-left: 0.5rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <div>
        <h1>Webhook history</h1>
        <div class="sub">Omnivore <code>PAGE_CREATED</code> → 13ft → ladder-go → <code>savePage</code></div>
      </div>
      <nav class="top" aria-label="Sections">
        <a href="/history" aria-current="page">History</a>
        <a href="/">Proxy</a>
        <a href="/stats">Stats JSON</a>
        <a href="/health">Health</a>
      </nav>
    </header>

    <div class="stats">
      <div class="stat">
        <span class="label">Webhooks</span>
        <span class="value">${number(totals.total)}</span>
        <span class="note">${number(totals.duplicate)} duplicate · ${number(totals.unauthorized)} rejected</span>
      </div>
      <div class="stat">
        <span class="label">Updated</span>
        <span class="value accent">${number(totals.updated)}</span>
        <span class="note">${number(totals.paywall_detected)} paywalls found</span>
      </div>
      <div class="stat">
        <span class="label">Success rate</span>
        <span class="value">${Math.round((totals.success_rate || 0) * 100)}<small>%</small></span>
        <span class="note">of ${number(totals.handled)} handled runs</span>
      </div>
      <div class="stat">
        <span class="label">Skipped</span>
        <span class="value">${number(totals.skipped)}</span>
        <span class="note">already complete</span>
      </div>
      <div class="stat">
        <span class="label">Aborted / failed</span>
        <span class="value${totals.aborted + totals.failed > 0 ? " bad" : ""}">${number(totals.aborted)}<small> / </small>${number(totals.failed)}</span>
        <span class="note">left untouched</span>
      </div>
      <div class="stat">
        <span class="label">Text recovered</span>
        <span class="value">${compact(totals.chars_added)}<small> chars</small></span>
        <span class="note">avg ${escapeHtml(duration(totals.avg_duration_ms))} per webhook</span>
      </div>
    </div>

    <section>
      <div class="section-head">
        <h2>Last 24 hours</h2>
        <div class="legend">
          <span><i class="swatch" style="background:#34343d"></i>received</span>
          <span><i class="swatch" style="background:var(--accent)"></i>updated</span>
        </div>
      </div>
      ${activityChart(activity)}
    </section>

    <section>
      <div class="section-head">
        <h2>Recent runs</h2>
        <div class="legend"><span>showing ${visible.length} of ${entries.length}</span></div>
      </div>
      <div class="filters" role="navigation" aria-label="Filter by outcome">${filterLinks}</div>
      ${body}
    </section>

    <footer>
      <p>History keeps the last ${number(limit)} runs${
        totals.total > 0 ? ` · ${number(totals.total)} since this sidecar started` : ""
      }. Provider split: 13ft ${number(totals.providers["13ft"])}, ladder-go ${number(totals.providers["ladder-go"])}.
      <a href="/api/webhook/history">JSON</a></p>
    </footer>
  </div>
</body>
</html>`;
  };
}

module.exports = { createDashboardRenderer, renderDashboard: createDashboardRenderer() };

# omnivore-paywall-bypass

A webhook sidecar for a self-hosted [Omnivore](https://github.com/omnivore-app/omnivore).
When Omnivore saves a page that turns out to be paywalled or truncated, this service
fetches the full article through the existing `13ft` → `ladder-go` failover chain and
writes it back through Omnivore's GraphQL API.

The official Omnivore images are untouched: everything happens through the API, so an
upstream upgrade cannot break the integration.

It also still serves the original proxy at `/` — `/?url=<article>` fetches a page
through the same providers and returns it sanitized, with archive.today as the
last resort.

## How it works

```text
Omnivore save ──► PAGE_CREATED webhook ──► sidecar :3000/webhook/omnivore
                                               │
                                    GET article (GraphQL)
                                               │
                                  paywalled or truncated?
                                     │ no         │ yes
                                     ▼            ▼
                                   skip      13ft → ladder-go
                                                  │ (ladder-go can call
                                                  │  FlareSolverr for
                                                  │  Cloudflare titles)
                                                  ▼
                                        sanitize, measure text
                                                  │
                                   ≥20% longer and > MIN_CONTENT_LENGTH?
                                     │ no            │ yes
                                     ▼               ▼
                                  abort        savePage mutation
                                               (originalContent = HTML)
```

1. Omnivore POSTs `{ action, userId, page }` for a new page and waits at most 10 s.
   The sidecar answers `202 Accepted` immediately and works in the background.
2. It reads the stored article through the GraphQL `article` query and measures the
   stripped text. Short text (below `MIN_CONTENT_LENGTH`) or a subscription phrase
   (`"already a subscriber"`, …) marks it as paywalled.
3. The URL goes through `13ft` first, then `ladder-go`. `ladder-go` applies the
   ruleset in `ladder/ruleset.yaml` (and the upstream `everywall/ladder-rules` file
   for everything else), using Googlebot headers or FlareSolverr where a publisher
   needs them. archive.today is deliberately not used here: a CAPTCHA page would be
   saved as the article.
4. The result is stripped of scripts, gets a `<base>` for its relative links, and is
   written back with `savePage` — but only if it contains at least 20 % more text
   than Omnivore already had and clears the minimum length. Otherwise the original
   article is left alone.
5. A cooldown keyed by URL and page id (10 minutes by default) stops the
   `PAGE_CREATED` that `savePage` itself emits from starting over.
6. Every run is journaled: what was decided, by which provider, how many
   characters it gained, and how long it took. `/history` renders it.

## Setup

### 1. Configuration

```sh
cp .env.example .env
```

Fill in at least:

| Variable | Meaning |
| --- | --- |
| `OMNIVORE_API_URL` | GraphQL endpoint, e.g. `http://omnivore-api:4000/api/graphql` |
| `OMNIVORE_API_KEY` | API key from Omnivore: **Settings → API Keys** |
| `WEBHOOK_SECRET` | Optional. When set, the webhook must carry `?token=…`, `Authorization: <secret>` or `X-Webhook-Secret: <secret>` |
| `MIN_CONTENT_LENGTH` | Text shorter than this is treated as truncated (default `500`) |
| `OMNIVORE_BYPASS_LABEL` | Optional label attached to unlocked articles, e.g. `paywall-bypassed` |

The rest — `TIMEOUT`, `MAX_BYTES`, the provider URLs, `FLARESOLVERR_HOST`,
`WEBHOOK_COOLDOWN_SECONDS`, `REDIS_URL` — is documented in `.env.example`.

### 2. Start the stack

```sh
docker compose up -d                  # published image + 13ft + ladder-go
docker compose up -d --build          # …or build the sidecar from this checkout
docker compose --profile redis up -d  # optional shared cache
```

The sidecar image is published to Docker Hub as
`jontstaz/omnivore-paywall-bypass` for `linux/amd64` and `linux/arm64`.

`FLARESOLVERR_HOST` points at an existing FlareSolverr instance; this stack does not
run one. `ladder-go` appends `/v1` to that host itself, so do not include `/v1` in
`FLARESOLVERR_HOST` (the `FLARESOLVERR_URL` variable is the same address *with* `/v1`,
kept for tools that want the full endpoint).

Check it came up:

```sh
curl -s localhost:3000/health
# {"status":"ok","cache":"down"}   ← cache down is fine, Redis is optional
```

### 3. Register the webhook in Omnivore

Current Omnivore builds deliver webhooks through **rules**. In the Omnivore web UI:

1. Open **Settings → Rules** and click **Create a new rule**.
2. Name it anything (e.g. `Paywall bypass`), leave **Filter** empty — Omnivore
   defaults it to `in:all` — and set **When** to `PAGE_CREATED`. Click **OK**.
3. On the new rule, click **Add Action**, choose **Webhook**, paste
   `http://<sidecar-host>:3000/webhook/omnivore` (plus `?token=<WEBHOOK_SECRET>` if
   you set one) and click **OK**.

The rule is active immediately. Two consequences of how rules work:

- A rule allows one action of each type, so a second webhook URL needs a second rule.
- The filter must not be empty when set through the API. `in:all` is the UI default
  and matches everything.

Older builds (and builds that still expose **Settings → Webhooks**) can use the
legacy webhook instead; it sends the same payload:

```sh
curl -sS -X POST "$OMNIVORE_API_URL" \
  -H "Authorization: $OMNIVORE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "query": "mutation SetWebhook($input: SetWebhookInput!) { setWebhook(input: $input) { ... on SetWebhookSuccess { webhook { id url eventTypes } } ... on SetWebhookError { errorCodes } } }",
    "variables": { "input": {
      "url": "http://<sidecar-host>:3000/webhook/omnivore",
      "eventTypes": ["PAGE_CREATED"],
      "method": "POST",
      "contentType": "application/json",
      "enabled": true
    } }
  }'
```

Headless equivalents for the rules route, and for pre-seeding a fresh instance:

```sh
curl -sS -X POST "$OMNIVORE_API_URL" \
  -H "Authorization: $OMNIVORE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "query": "mutation SetRule($input: SetRuleInput!) { setRule(input: $input) { ... on SetRuleSuccess { rule { id name eventTypes actions { type params } } } ... on SetRuleError { errorCodes } } }",
    "variables": { "input": {
      "name": "Paywall bypass",
      "filter": "in:all",
      "actions": [{ "type": "WEBHOOK", "params": ["http://<sidecar-host>:3000/webhook/omnivore"] }],
      "enabled": true,
      "eventTypes": ["PAGE_CREATED"]
    } }
  }'
```

Both routes POST the same body, which is what the sidecar parses:

```json
{ "action": "created", "userId": "…", "page": { "id": "…", "slug": "…", "url": "…" } }
```

The URL is fetched by the Omnivore API container, so it must be reachable from
there — `http://host.docker.internal:3000/…`, the compose service name, or the LAN
address, not `localhost` unless both run in the same container. Delivery times out
after 5 s, which is why the sidecar answers `202` before doing any work.

### 4. Watch it work

Save a paywalled article and follow the sidecar log:

```sh
docker compose logs -f omnivore-paywall-bypass
```

```text
webhook: accepted PAGE_CREATED https://www.smh.com.au/politics/federal/budget-2026
webhook: paywall detected on https://www.smh.com.au/… (only 180 chars of text)
13ft: failed for https://www.smh.com.au/…: ECONNREFUSED
webhook: updated https://www.smh.com.au/… via ladder-go (180 -> 7421 chars)
```

Every outcome logs one line: `skipped`, `paywall detected`, `updated`, `aborted` or
`failed`, with the reason.

The same runs are on `http://<sidecar-host>:3000/history`: totals, a 24-hour activity
strip, and a row per webhook — article, outcome, provider, character count before and
after, duration and reason — filterable by outcome. The JSON behind it is at
`/api/webhook/history`.

### Why "skipped duplicate" appears in the log

`savePage` writes the page back to Omnivore, and Omnivore fires `PAGE_CREATED` for
that write too. The second event is the sidecar hearing its own echo; the cooldown
recognises the same URL and id and drops it before any fetching. It shows up in the
journal as `duplicate` and does not count towards the success rate. Seeing one
duplicate after each update is the loop guard working — without it, every save would
start another round.

Duplicates are not the same as `skipped`: a *skip* is an article Omnivore already had
in full, so there was nothing to repair.

## The ruleset

`ladder/ruleset.yaml` adds rules for Australian mastheads. `ladder-go` loads it
before the upstream file:

```yaml
RULESET: "/ruleset.yaml;https://raw.githubusercontent.com/everywall/ladder-rules/main/ruleset.yaml"
```

Both files are parsed and appended, and the first matching rule wins, so anything in
our file shadows an upstream rule for the same domain; every other site still gets
the upstream rules.

Three groups:

- **FlareSolverr** (`www.smh.com.au`, `www.theage.com.au`,
  `www.brisbanetimes.com.au`, `www.watoday.com.au`, `www.afr.com`): the article only
  appears in a real browser, so the page is rendered and the injection removes the
  overlay from the rendered DOM.
- **Googlebot headers** (News Corp: `news.com.au`, `dailytelegraph.com.au`,
  `heraldsun.com.au`, … `theaustralian.com.au`): the crawler build of the page has
  the whole article, so no browser is needed.
- **Googlebot headers, regional and independent** (`canberratimes.com.au`,
  `theland.com.au`, `thewest.com.au`, `crikey.com.au`, `thesaturdaypaper.com.au`, …).

Every rule ends with the same `head` injection. It un-hides any paywall/regwall/piano
element that still holds article paragraphs (more than two `<p>`), removes the ones
that are just offers, and restores scrolling on `<html>`/`<body>`.

To add a publisher, copy a group and either change its `domains` list or add a new
rule; the script is a YAML anchor (`*paywall-removal`), so it is defined once.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/webhook/omnivore` | Omnivore webhook; `202` when accepted, `401` with a bad secret, `200` for ignored events |
| `GET` | `/?url=…&refresh=1` | Original proxy: fetch, sanitize and return a page |
| `GET` | `/archive?url=…` | Redirect to archive.today for a URL |
| `GET` | `/history` | Dashboard: totals, 24-hour activity, recent runs |
| `GET` | `/api/webhook/history?limit=n` | The same runs and totals as JSON |
| `GET` | `/health` | Liveness plus cache state |
| `GET` | `/stats` | Proxy counters plus the webhook totals |

## Configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Listen port |
| `TIMEOUT` | `20000` | Per-provider budget in ms, covering the body |
| `MAX_BYTES` | `5242880` | Larger provider responses count as a failure |
| `REDIS_URL` | `redis://redis:6379` | Shared cache and webhook cooldown; optional |
| `LADDER13FT_URL` | `http://ladder13ft:5000` | 13ft provider (its gunicorn listens on 5000) |
| `LADDER_GO_URL` | `http://ladder-go:8080` | ladder-go provider |
| `ALLOW_PRIVATE_TARGETS` | `false` | Permit targets on loopback, LAN and other private ranges |
| `OMNIVORE_API_URL` | `http://omnivore-api:4000/api/graphql` | Omnivore GraphQL endpoint |
| `OMNIVORE_API_KEY` | — | Omnivore API key, sent as the `Authorization` header |
| `WEBHOOK_SECRET` | — | Shared secret for the webhook (query, `Authorization` or `X-Webhook-Secret`) |
| `MIN_CONTENT_LENGTH` | `500` | Articles with less text are treated as truncated |
| `OMNIVORE_BYPASS_LABEL` | — | Label applied after a successful unlock |
| `WEBHOOK_COOLDOWN_SECONDS` | `600` | Duplicate-processing window; `0` disables it |
| `WEBHOOK_HISTORY_SIZE` | `500` | Webhook runs kept for the dashboard |

Short-form domains (`x.com`, `twitter.com`, `reddit.com`, `github.com`) are exempt
from the length rule, since their posts really are short.

## Safety

- Only `http`/`https` URLs without credentials are accepted by the proxy; targets
  that are, or resolve to, private, loopback or link-local addresses are refused with
  a 400 unless `ALLOW_PRIVATE_TARGETS` is set.
- Provider output is stripped of scripts and served with `script-src 'none'`.
- The webhook only ever overwrites an article when the new text is meaningfully
  longer, never when the provider returned a block or challenge page.
- `POST /webhook/omnivore` is open unless `WEBHOOK_SECRET` is set, and it makes the
  sidecar fetch arbitrary URLs. Set the secret whenever the port is not private, and
  keep it on the LAN.

## Layout

```text
src/server.js     startup and graceful shutdown
src/app.js        routes, the proxy flow, and the webhook mount
src/providers.js  provider order, cache TTLs, size- and time-limited fetching
src/url.js        URL validation and private-address checks
src/detect.js     block and challenge page detection
src/sanitize.js   script stripping and <base> injection
src/paywall.js    truncation and paywall-phrase detection
src/omnivore.js   GraphQL client: article query and savePage mutation
src/webhook.js    signature check, payload parsing, bypass pipeline, cooldown
src/history.js    capped run journal and totals, in Redis or in memory
src/dashboard.js  server-rendered /history page
src/cache.js      Redis cache that never blocks a request; in-memory cache for tests
src/views.js      the home page
ladder/           custom ladder-go ruleset
test/             node:test suites (no extra dependencies)
```

## Develop

```sh
npm ci
npm test
docker compose up --build   # full stack on http://localhost:3000
```

## Release

The `build` workflow tests, then builds and pushes a multi-arch image
(`linux/amd64`, `linux/arm64`) to Docker Hub. It runs on pushes to `main`, on `v*`
tags, on pull requests (test and build only, never a push) and on demand from the
Actions tab.

```sh
git tag v2.1.0 && git push origin v2.1.0
```

Resulting tags on `jontstaz/omnivore-paywall-bypass`:

| Trigger | Tags |
| --- | --- |
| push to `main` | `latest`, `sha-<short>` |
| tag `v2.1.0` | `2.1.0`, `2.1`, `sha-<short>` |
| pull request | none (built, not pushed) |

It needs two repository secrets: `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a
Docker Hub access token with read/write scope, not the account password).

```sh
docker pull jontstaz/omnivore-paywall-bypass:latest
docker run --rm -p 3000:3000 -e OMNIVORE_API_URL=… -e OMNIVORE_API_KEY=… \
  jontstaz/omnivore-paywall-bypass:latest
```

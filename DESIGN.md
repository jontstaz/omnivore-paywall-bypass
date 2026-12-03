# DESIGN.md — Omnivore Paywall Bypass sidecar

## 1. Aesthetic Point of View

- **Reference World**: an avionics instrument cluster bolted to a rack — matte panels, engraved labels, one amber caution light.
- **Surface Polarity**: Architectural Dark (Matte Carbon).
- **Density**: High-Density Operational.

The dashboard is read by one person checking whether their reading queue was repaired, usually for thirty seconds. It owes them numbers first, prose last.

## 2. Color Tokens (90% Neutral / 10% Accent)

- `--bg-canvas`: `#101012` — page background
- `--bg-surface`: `#17171b` — table header, detail wells
- `--bg-subtle`: `#1e1e24` — hover row
- `--fg-primary`: `#f4f4f5` — 17.3:1 on canvas
- `--fg-secondary`: `#a8a8b2` — 8.1:1 on canvas
- `--fg-muted`: `#8b8b96` — 5.6:1 on canvas
- `--border-hairline`: `#2a2a31`
- `--accent`: `#f59e0b` — amber; the only signal hue
- `--accent-fg`: `#101012` — 8.9:1 on accent
- `--state-bad`: `#fca5a5` — 10.0:1, failures only
- `--state-quiet`: `#8b8b96` — skips and duplicates

Outcome badges carry the only colour in the table: amber for `updated`, `--fg-secondary` for skips, `--state-bad` for failures and aborts. Everything else is neutral.

## 3. Typography & Optical Rules

- **Display / UI font**: system stack (`ui-sans-serif`, `-apple-system`, `Segoe UI`, `Roboto`), 600 for labels, 400 for values.
- **Body**: max-width 68ch; line-height 1.55.
- **Monospace**: `ui-monospace`, `SFMono-Regular`, `Menlo`, with `font-variant-numeric: tabular-nums` on every number, timestamp and duration.
- Section labels: 11px, uppercase, `letter-spacing: 0.08em`, `--fg-muted`.

## 4. Spatial Grid & Geometry

- **Max container**: 76rem, gutter `clamp(1rem, 3vw, 2.5rem)`.
- **Layout motif**: full-width hairline-separated bands, not cards; the stat strip is a single row of cells divided by 1px rules.
- **Radius**: 3px on badges and inputs, 6px on the two inset wells. Nothing else is rounded.

## 5. Motion & Affordances

- **Curve & timing**: `cubic-bezier(0.22, 1, 0.36, 1)`, 120ms on background-color only.
- **States**: row hover shifts to `--bg-subtle`; `:focus-visible` gets a 2px amber offset outline; links are underlined on hover.

## 6. Anti-Patterns Specific to This Brand

- Never a gradient, glow or drop shadow; depth comes from hairlines and tonal steps.
- Never a multi-hue chart; bars are neutral with amber reserved for the outcome that matters.
- Never hide the reason a bypass was skipped — the table always shows the short cause.

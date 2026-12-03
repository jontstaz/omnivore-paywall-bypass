"use strict";

// Phrases subscription pages use to stop the article. Deliberately literal:
// short, ambiguous words ("subscribe") would match ordinary article copy.
const PAYWALL_PHRASES = [
  "you've read your last free article",
  "already a subscriber",
  "subscribe to continue reading",
  "start free trial",
  "start your free trial",
  "create a free account to continue",
  "sign in to continue reading",
  "this article is for subscribers only",
];

// Domains whose posts are genuinely short, so a low word count says nothing
// about whether Omnivore got the whole thing.
const SHORT_FORM_DOMAINS = ["x.com", "twitter.com", "reddit.com", "github.com"];

const ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&mdash;": "—",
  "&ndash;": "–",
  "&rsquo;": "’",
  "&lsquo;": "‘",
  "&ldquo;": "“",
  "&rdquo;": "”",
};

/** The article's readable text: markup, scripts and styles removed. */
function textOf(html) {
  return String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, (entity) => {
      const named = ENTITIES[entity.toLowerCase()];
      if (named) return named;
      if (entity.startsWith("&#")) {
        const code = Number(entity.slice(2, -1));
        return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
      }
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function textLength(html) {
  return textOf(html).length;
}

function isShortForm(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return false;
  }
  return SHORT_FORM_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Whether an Omnivore page looks paywalled or truncated. Returns the reason so
 * the webhook log says why a bypass ran, not just that one did.
 */
function detectPaywall({ url, content, minContentLength = 500 }) {
  const text = textOf(content);
  const length = text.length;

  if (length < minContentLength) {
    if (isShortForm(url)) {
      return { paywalled: false, reason: "short-form domain", textLength: length };
    }
    return { paywalled: true, reason: `only ${length} chars of text`, textLength: length };
  }

  const lower = text.toLowerCase();
  const phrase = PAYWALL_PHRASES.find((candidate) => lower.includes(candidate));
  if (phrase) {
    return { paywalled: true, reason: `paywall phrase: "${phrase}"`, textLength: length };
  }

  return { paywalled: false, reason: "full article", textLength: length };
}

module.exports = {
  PAYWALL_PHRASES,
  SHORT_FORM_DOMAINS,
  detectPaywall,
  isShortForm,
  textLength,
  textOf,
};

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { detectPaywall, isShortForm, PAYWALL_PHRASES, textLength, textOf } = require("../src/paywall");

const paragraph =
  "<p>A federal budget is more than a set of numbers. It is a statement about who pays, who benefits, " +
  "and what the government of the day believes the country should look like in ten years time.</p>";

const article = (body) => `<html><head><title>Budget</title></head><body>${body}</body></html>`;

test("strips markup, scripts, styles and entities when measuring text", () => {
  const html = `<style>.a{color:red}</style><script>var x = "ignore me";</script><p>One &amp; two&nbsp;&nbsp;three.</p>`;
  assert.equal(textOf(html), "One & two three.");
  assert.equal(textLength(html), 16);
  assert.equal(textLength(""), 0);
  assert.equal(textLength(undefined), 0);
});

test("long clean articles are not paywalled", () => {
  const result = detectPaywall({ url: "https://www.smh.com.au/politics/budget", content: article(paragraph.repeat(6)) });
  assert.equal(result.paywalled, false);
  assert.equal(result.reason, "full article");
});

test("short text counts as truncated", () => {
  const result = detectPaywall({ url: "https://www.afr.com/policy/budget", content: article("<p>Just the first paragraph.</p>") });
  assert.equal(result.paywalled, true);
  assert.match(result.reason, /chars of text/);
});

test("the minimum length is configurable", () => {
  const content = article(`<p>${"word ".repeat(60)}</p>`);
  assert.equal(detectPaywall({ url: "https://example.com/a", content }).paywalled, true);
  assert.equal(detectPaywall({ url: "https://example.com/a", content, minContentLength: 100 }).paywalled, false);
});

test("short-form domains are exempt from the length rule only", () => {
  for (const url of ["https://x.com/someone/status/1", "https://twitter.com/a", "https://www.reddit.com/r/x", "https://github.com/a/b/issues/1"]) {
    assert.equal(isShortForm(url), true, url);
    const result = detectPaywall({ url, content: article("<p>hello</p>") });
    assert.equal(result.paywalled, false, url);
    assert.equal(result.reason, "short-form domain");
  }

  assert.equal(isShortForm("https://notgithub.com/a"), false);
  assert.equal(isShortForm("not a url"), false);
});

test("every paywall phrase triggers on otherwise long content", () => {
  for (const phrase of PAYWALL_PHRASES) {
    const result = detectPaywall({
      url: "https://www.theage.com.au/national/story",
      content: article(`${paragraph.repeat(4)}<div class="offer"><p>${phrase.toUpperCase()}</p></div>`),
    });
    assert.equal(result.paywalled, true, phrase);
    assert.match(result.reason, /paywall phrase/);
  }
});

test("phrases match case-insensitively across markup boundaries", () => {
  const content = article(`${paragraph.repeat(3)}<span>Sign in to</span> <span>continue reading</span>`);
  assert.equal(detectPaywall({ url: "https://example.com/a", content }).paywalled, true);
});

test("a phrase on a short-form post still does not trigger", () => {
  const content = article("<p>subscribe to continue reading</p>");
  assert.equal(detectPaywall({ url: "https://x.com/a", content }).paywalled, false);
});

test("article copy that merely mentions subscriptions is not paywalled", () => {
  const content = article(`${paragraph.repeat(4)}<p>Streaming services raised prices again this year.</p>`);
  assert.equal(detectPaywall({ url: "https://example.com/a", content }).paywalled, false);
});

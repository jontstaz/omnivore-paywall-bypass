"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createOmnivoreClient } = require("../src/omnivore");

const UUID = "2f8f3c1e-9a54-4a1b-8f0e-3d0f4b6c7a12";

// Records every request and answers with `reply`, which receives the parsed
// GraphQL body so tests can assert on the query and variables together.
function mockFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return reply(body, calls.length);
  };
  return { calls, fetchImpl };
}

const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

// Shape returned by Omnivore for `article`: the ArticleResult union.
const articleSuccess = (article) => json({ data: { article: { __typename: "ArticleSuccess", article } } });

const ARTICLE = {
  id: UUID,
  slug: "budget-2026",
  url: "https://www.smh.com.au/politics/budget-2026",
  title: "Budget 2026",
  content: "<p>Full text</p>",
  wordsCount: 900,
};

test("getArticle asks the article query with the slug and API key", async () => {
  const { calls, fetchImpl } = mockFetch(() => articleSuccess(ARTICLE));
  const client = createOmnivoreClient({ apiUrl: "http://omnivore/api/graphql", apiKey: "key-123", fetchImpl });

  const article = await client.getArticle("budget-2026");

  assert.deepEqual(article, ARTICLE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://omnivore/api/graphql");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "key-123");
  assert.match(calls[0].body.query, /article\(slug: \$slug, username: \$username\)/);
  assert.deepEqual(calls[0].body.variables, { slug: "budget-2026", username: "" });
});

test("getArticle passes a page id through the slug argument", async () => {
  // Omnivore's resolver queries id when the slug is a UUID, so the client does
  // not need to know which one it holds.
  const { calls, fetchImpl } = mockFetch(() => articleSuccess(ARTICLE));
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl });

  assert.deepEqual(await client.getArticle(UUID), ARTICLE);
  assert.deepEqual(calls[0].body.variables, { slug: UUID, username: "" });
  // No key configured, so no Authorization header is invented.
  assert.equal(calls[0].init.headers.authorization, undefined);
});

test("getArticle returns null when Omnivore reports NOT_FOUND", async () => {
  const { fetchImpl } = mockFetch(() => json({ data: { article: { __typename: "ArticleError", errorCodes: ["NOT_FOUND"] } } }));
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl });
  assert.equal(await client.getArticle("missing"), null);
});

test("getArticle raises error codes other than NOT_FOUND", async () => {
  const { fetchImpl } = mockFetch(() => json({ data: { article: { errorCodes: ["BAD_DATA"] } } }));
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl });
  await assert.rejects(client.getArticle("slug"), /BAD_DATA/);
});

test("savePage sends the documented SavePageInput shape", async () => {
  const { calls, fetchImpl } = mockFetch(() =>
    json({ data: { savePage: { __typename: "SaveSuccess", url: "https://e.com/a", clientRequestId: "abc" } } }),
  );
  const client = createOmnivoreClient({ apiUrl: "http://x", apiKey: "k", fetchImpl });

  await client.savePage("https://e.com/a", "<html>full</html>", ["paywall-bypassed"]);

  const { query, variables } = calls[0].body;
  assert.match(query, /mutation SavePage\(\$input: SavePageInput!\)/);
  assert.match(query, /\.\.\. on SaveError \{\s*errorCodes\s+message/);
  assert.equal(variables.input.url, "https://e.com/a");
  assert.equal(variables.input.originalContent, "<html>full</html>");
  assert.equal(variables.input.source, "api");
  assert.match(variables.input.clientRequestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // SavePageInput.labels is [CreateLabelInput!]: objects with a name.
  assert.deepEqual(variables.input.labels, [{ name: "paywall-bypassed" }]);
});

test("savePage omits labels when none are configured", async () => {
  const { calls, fetchImpl } = mockFetch(() => json({ data: { savePage: { clientRequestId: "abc" } } }));
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl });

  await client.savePage("https://e.com/a", "<html></html>", ["", undefined]);

  assert.equal("labels" in calls[0].body.variables.input, false);
});

test("savePage raises the error codes Omnivore returns", async () => {
  const { fetchImpl } = mockFetch(() =>
    json({ data: { savePage: { __typename: "SaveError", errorCodes: ["BAD_REQUEST", "UNAUTHORIZED"], message: "nope" } } }),
  );
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl });

  await assert.rejects(client.savePage("https://e.com/a", "<html></html>"), /BAD_REQUEST, UNAUTHORIZED \(nope\)/);
});

test("GraphQL errors, HTTP errors and timeouts surface as exceptions", async () => {
  const graphqlError = createOmnivoreClient({
    apiUrl: "http://x",
    fetchImpl: async () => json({ errors: [{ message: "Field 'article' is missing" }] }),
  });
  await assert.rejects(graphqlError.getArticle("slug"), /Field 'article' is missing/);

  const httpError = createOmnivoreClient({
    apiUrl: "http://x",
    fetchImpl: async () => new Response("nope", { status: 502 }),
  });
  await assert.rejects(httpError.getArticle("slug"), /HTTP 502/);

  const refused = createOmnivoreClient({
    apiUrl: "http://x",
    fetchImpl: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    },
  });
  await assert.rejects(refused.getArticle("slug"), /ECONNREFUSED/);

  const slow = createOmnivoreClient({
    apiUrl: "http://x",
    timeoutMs: 20,
    fetchImpl: (url, { signal }) =>
      new Promise((resolve, reject) => {
        // AbortSignal.timeout's timer does not hold the event loop open, and a
        // promise nobody settles would let the test end before the abort.
        const keepAlive = setTimeout(() => reject(new Error("never aborted")), 5000);
        signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        });
      }),
  });
  await assert.rejects(slow.getArticle("slug"), /timed out after 20 ms/);
});

test("getArticle needs an argument", async () => {
  const client = createOmnivoreClient({ apiUrl: "http://x", fetchImpl: async () => json({ data: {} }) });
  await assert.rejects(client.getArticle(""), /needs a slug or id/);
});

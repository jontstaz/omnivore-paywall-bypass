"use strict";

const { randomUUID } = require("node:crypto");

// `article` takes either argument; Omnivore resolves id first, then slug.
const ARTICLE_QUERY = `query Article($id: ID, $slug: String) {
  article(id: $id, slug: $slug) {
    id
    slug
    url
    title
    content
    wordsCount
  }
}`;

// savePage returns a union: SaveSuccess carries the request id back, SaveError
// carries the reasons it refused.
const SAVE_PAGE_MUTATION = `mutation SavePage($input: SavePageInput!) {
  savePage(input: $input) {
    ... on SaveSuccess {
      clientRequestId
    }
    ... on SaveError {
      errorCodes
    }
  }
}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Thin Omnivore GraphQL client. It only knows the two operations the sidecar
 * needs, so there is no schema dependency and nothing to keep in sync with
 * Omnivore releases.
 */
function createOmnivoreClient({ apiUrl, apiKey, fetchImpl = fetch, timeoutMs = 15000, log = () => {} }) {
  async function request(query, variables) {
    const headers = { "content-type": "application/json" };
    // Omnivore's API key is the Authorization value itself, not a bearer token.
    if (apiKey) headers.authorization = apiKey;

    let res;
    try {
      res = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const reason = err.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : err.cause?.code || err.message;
      throw new Error(`Omnivore request failed: ${reason}`);
    }

    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Omnivore returned HTTP ${res.status}`);
    }

    const body = await res.json();
    if (body.errors?.length) {
      throw new Error(`Omnivore GraphQL: ${body.errors.map((error) => error.message).join("; ")}`);
    }
    return body.data;
  }

  /** The article behind a slug or id, or null when Omnivore has no such page. */
  async function getArticle(slugOrId) {
    if (!slugOrId) throw new Error("getArticle needs a slug or id");

    const byId = UUID.test(slugOrId);
    let article = (await request(ARTICLE_QUERY, byId ? { id: slugOrId } : { slug: slugOrId })).article;

    // A slug can look like a UUID and vice versa; one lookup with the other
    // argument is cheaper than asking callers to know which they hold.
    if (!article) {
      article = (await request(ARTICLE_QUERY, byId ? { slug: slugOrId } : { id: slugOrId })).article;
    }

    return article || null;
  }

  /**
   * Write fetched HTML back over an existing page. The original URL is reused
   * so Omnivore updates the page instead of creating a second one.
   */
  async function savePage(url, html, labels = []) {
    const input = {
      clientRequestId: randomUUID(),
      url,
      source: "api",
      originalContent: html,
    };

    const wanted = labels.filter(Boolean);
    if (wanted.length > 0) input.labels = wanted;

    const data = await request(SAVE_PAGE_MUTATION, { input });
    const result = data?.savePage;

    if (result?.errorCodes?.length) {
      throw new Error(`Omnivore savePage failed: ${result.errorCodes.join(", ")}`);
    }
    if (!result) {
      throw new Error("Omnivore savePage returned no result");
    }

    log(`omnivore: saved ${url}`);
    return result;
  }

  return { getArticle, savePage };
}

module.exports = { createOmnivoreClient, ARTICLE_QUERY, SAVE_PAGE_MUTATION };

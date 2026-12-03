"use strict";

const { randomUUID } = require("node:crypto");

// Omnivore's getArticleResolver scopes the lookup to the API key's own library
// and ignores `username`; its slug argument also accepts a page id (it queries
// id when the value is a UUID). The empty username is therefore correct here:
// the value would only matter on a future schema change.
const ARTICLE_QUERY = `query GetArticle($slug: String!, $username: String!) {
  article(slug: $slug, username: $username) {
    ... on ArticleSuccess {
      article {
        id
        slug
        url
        title
        content
        wordsCount
      }
    }
    ... on ArticleError {
      errorCodes
    }
  }
}`;

// SavePageInput.labels is [CreateLabelInput!], i.e. objects, not names.
const SAVE_PAGE_MUTATION = `mutation SavePage($input: SavePageInput!) {
  savePage(input: $input) {
    ... on SaveSuccess {
      url
      clientRequestId
    }
    ... on SaveError {
      errorCodes
      message
    }
  }
}`;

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

  /** The article behind a slug or page id, or null when Omnivore has no such page. */
  async function getArticle(slugOrId) {
    if (!slugOrId) throw new Error("getArticle needs a slug or id");

    const result = (await request(ARTICLE_QUERY, { slug: slugOrId, username: "" })).article;

    if (result?.errorCodes?.length) {
      if (result.errorCodes.includes("NOT_FOUND")) return null;
      throw new Error(`Omnivore article lookup failed: ${result.errorCodes.join(", ")}`);
    }

    return result?.article || null;
  }

  /**
   * Write fetched HTML back over an existing page. savePage upserts by URL, so
   * the original URL reuses the existing item instead of creating a second one.
   */
  async function savePage(url, html, labels = []) {
    const input = {
      clientRequestId: randomUUID(),
      url,
      source: "api",
      originalContent: html,
      labels: labels.filter(Boolean).map((name) => ({ name })),
    };
    if (input.labels.length === 0) delete input.labels;

    const result = (await request(SAVE_PAGE_MUTATION, { input })).savePage;

    if (result?.errorCodes?.length) {
      const detail = result.message ? ` (${result.message})` : "";
      throw new Error(`Omnivore savePage failed: ${result.errorCodes.join(", ")}${detail}`);
    }
    if (!result) {
      throw new Error("Omnivore savePage returned no result");
    }

    log(`omnivore: saved ${url}`);
    return result;
  }

  return { getArticle, savePage };
}

module.exports = { ARTICLE_QUERY, SAVE_PAGE_MUTATION, createOmnivoreClient };

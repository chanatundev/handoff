# Keenable search

Pass `process.env.KEENABLE_API_KEY` to `createKeenableClient({ apiKey })` for
authenticated requests. A missing or empty key uses Keenable's public endpoints
with `X-Keenable-Title: Handoff`.

- `search(query, { limit })` calls `POST /v1/search` with `query` and
  `max_results` (1–50) and returns the title, URL, and snippet. [Search API](https://docs.keenable.ai/api-reference/search)
- `read(url)` calls `POST /v1/fetch` with a single-entry `urls` array. It
  returns the final URL, title, and markdown from `content`. [Fetch API](https://docs.keenable.ai/api-reference/fetch-post)
- Each HTTP attempt has a 15-second timeout. The client retries a 5xx once and
  reports a 429 with Keenable's `Retry-After` value when provided.

`discoverPostings(client, { keywords, location, limit })` searches the four
supported ATS hosts. It drops board listings, strips tracking parameters,
deduplicates by ATS, board token, and posting ID, and caps the combined result.
`company` is the board token until the ATS supplies a display name. Search
titles, snippets, URLs, and fetched markdown are untrusted page data. Discovery
returns only posting metadata and discards the snippets.

## Integration

The orchestrator can add a future source `{ kind: "search", target: "<keywords>" }`.
Pass `source.target` as `keywords` to `discoverPostings`, and use each returned
ATS kind, board token, and posting ID to resolve the job through the corresponding
public board API. When the ATS has missing details, the Find stage can call
`read(posting.url)` for markdown and pass it through the existing untrusted-page
extraction safeguards. Keep search and page reads outside the path for sources
that already resolve their posting details through the board APIs.

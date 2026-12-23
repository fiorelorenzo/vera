/**
 * TENANT-ONLY (LOR-1722): a tool result reads the same on every request. The agents SDK marks the end of a request for the prompt
 * cache, and to hold the marker it turns a result that is a string into a list of one text block. The next request sends the string
 * again, so what was written to the cache under the list may not be found, and is written and paid for once more: the step before
 * an approval is the one the call after the answer should read. So a result of one plain text block leaves as its text, with the
 * marker on the result itself, whether it is the marked one or not.
 */
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface Block {
  type?: string;
  text?: string;
  content?: unknown;
  cache_control?: unknown;
}

/** How the SDK writes a result held as a list that starts with text. A body without one is sent without being read. */
const LISTED_RESULT = '"type":"tool_result","content":[{"type":"text"';

/** A text block that holds nothing else to keep: one with citations, say, stays a block. */
const PLAIN_TEXT_KEYS: Record<string, true> = { type: true, text: true, cache_control: true };

function asText(body: string): string {
  const request = JSON.parse(body) as { messages?: Array<{ content?: string | Block[] }> };
  for (const { content } of request.messages ?? []) {
    if (!Array.isArray(content)) {
      continue;
    }
    for (const result of content) {
      const listed = result.content;
      if (result.type !== 'tool_result' || !Array.isArray(listed) || listed.length !== 1) {
        continue;
      }
      const only = listed[0] as Block;
      if (
        only.type !== 'text' ||
        typeof only.text !== 'string' ||
        !Object.keys(only).every((key) => Object.hasOwn(PLAIN_TEXT_KEYS, key))
      ) {
        continue;
      }
      result.content = only.text;
      if (only.cache_control != null) {
        result.cache_control = only.cache_control;
      }
    }
  }
  return JSON.stringify(request);
}

/** The model client's `fetch`, sending every Messages request with its text results in one shape. */
export function createStableResultFetch(base: Fetch = fetch): Fetch {
  return (input, init) => {
    const body = init?.body;
    return typeof body === 'string' && body.includes(LISTED_RESULT)
      ? base(input, { ...init, body: asText(body) })
      : base(input, init);
  };
}

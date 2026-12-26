/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Custom OpenAI-compatible endpoints are asked for a streamed turn's token counts (`stream_options`), which a few servers refuse
 * with a 400 naming the field. The turn is then sent once more without it, the endpoint is remembered while the head runs so it is
 * not asked again, and its turns are written in the ledger with unknown (zero) tokens (LOR-1879).
 */
const refusing = new Set<string>();

/** Whether `endpoint` has refused to report token counts since the head started. */
export const refusesStreamUsage = (endpoint?: string | null): boolean =>
  endpoint != null && refusing.has(endpoint);

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The request's body without `stream_options`, or undefined when it has none. */
function withoutStreamOptions(body: unknown): string | undefined {
  if (typeof body !== 'string' || !body.includes('"stream_options"')) {
    return undefined;
  }
  const { stream_options: dropped, ...rest } = JSON.parse(body) as Record<string, unknown>;
  return dropped === undefined ? undefined : JSON.stringify(rest);
}

/** `baseFetch` for the client of a custom OpenAI-compatible endpoint. */
export function streamUsageFetch(endpoint: string, baseFetch?: Fetch): Fetch {
  return async (input, init) => {
    const send = baseFetch ?? globalThis.fetch;
    const bare = withoutStreamOptions(init?.body);
    if (bare === undefined) {
      return send(input, init);
    }
    if (refusing.has(endpoint)) {
      return send(input, { ...init, body: bare });
    }
    const response = await send(input, init);
    if (response.status !== 400 && response.status !== 422) {
      return response;
    }
    if (!(await response.clone().text()).includes('stream_options')) {
      return response;
    }
    refusing.add(endpoint);
    return send(input, { ...init, body: bare });
  };
}

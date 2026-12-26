/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "Model calls".
 *
 * What a model answer says it used, read while it is streamed through: Anthropic Messages and OpenAI Responses, as server-sent events or
 * as one JSON body. `write` takes the bytes as they pass, `usage` answers what has been seen. A stream cut before its last usage event is
 * counted by estimate: four characters of what was streamed to a token, and the request's size when the input was never stated.
 */

/** A JSON body larger than this is not read for its usage. */
const MAX_JSON_CHARS = 8 * 1024 * 1024;

function usageReader(streaming) {
  const seen = { input: 0, write: 0, read: 0, output: 0 };
  const decoder = new TextDecoder();
  let pending = '';
  /** Whether the provider stated its final count, and how much text was streamed for when it did not. */
  let final = false;
  let streamed = 0;

  const take = (usage) => {
    if (!usage) {
      return;
    }
    const cached = usage.input_tokens_details?.cached_tokens ?? 0;
    if (usage.input_tokens != null) {
      seen.input = usage.input_tokens - cached;
    }
    seen.write = usage.cache_creation_input_tokens ?? seen.write;
    seen.read = usage.cache_read_input_tokens ?? (cached || seen.read);
    seen.output = usage.output_tokens ?? seen.output;
  };
  const read = (text) => {
    try {
      const data = JSON.parse(text);
      take(data.usage ?? data.message?.usage ?? data.response?.usage);
      final ||=
        (data.type === 'message_delta' && data.usage != null) ||
        data.type === 'response.completed' ||
        data.type === 'response.incomplete';
      const delta = data.delta;
      const piece =
        typeof delta === 'string' ? delta : (delta?.text ?? delta?.thinking ?? delta?.partial_json);
      streamed += piece?.length ?? 0;
    } catch {
      // not a JSON event: nothing to count
    }
  };

  return {
    write(chunk) {
      pending += decoder.decode(chunk, { stream: true });
      if (!streaming) {
        pending = pending.slice(0, MAX_JSON_CHARS);
        return;
      }
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith('data:') && (line.includes('"usage"') || line.includes('"delta"'))) {
          read(line.slice(5));
        }
      }
    },
    usage(estimate = 0) {
      if (!streaming) {
        read(pending);
      } else if (!final) {
        return {
          ...seen,
          input: seen.input || seen.read || seen.write ? seen.input : estimate,
          output: Math.max(seen.output, Math.ceil(streamed / 4)),
        };
      }
      return seen;
    },
  };
}

module.exports = { usageReader };

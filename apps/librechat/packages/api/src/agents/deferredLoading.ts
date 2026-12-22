/**
 * TENANT-ONLY (LOR-1697): Anthropic's own deferred loading, put on the wire. A tool added to the list in the middle of a chat moves
 * everything the prompt cache holds after the list. A tool sent with `defer_loading` from the first request does not: it costs
 * nothing until a `tool_reference` in a tool result shows it, at that point of the history. The agents SDK sends neither, so the
 * request is rewritten as it leaves: every tool the agent holds behind `tool_search` is listed as deferred, and the result of the
 * search (or of the skill) that loaded one refers to it. What the SDK binds, and what runs a call, stay as they were.
 */
import { logger } from '@librechat/data-schemas';
import { Constants, Providers } from '@librechat/agents';
import type { LCTool } from '@librechat/agents';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface Block {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | Block[];
  cache_control?: unknown;
}

interface Tool {
  name?: string;
  description?: string;
  input_schema?: unknown;
  defer_loading?: true;
  cache_control?: unknown;
}

interface Body {
  model?: string;
  tools?: Tool[];
  messages?: Array<{ role: string; content: string | Block[] }>;
}

export interface DeferredLoading {
  /** The tools behind `tool_search`, as they were when the run was built. */
  definitions: readonly LCTool[];
  /** The tool names a `tool_search` result lists. */
  foundNames: (result: string) => Iterable<string>;
  /** The deferred tools a skill's body names. */
  skillNames: (body: string) => readonly string[];
  /** By `skill` call id, what the skills of earlier turns loaded: the history holds their bodies away from the call. */
  loadedBySkillCall: ReadonlyMap<string, readonly string[]>;
}

/** Claude 4 and later on Anthropic's own API (or the subscription proxy); no other provider is sent `defer_loading`. */
export function supportsDeferredLoading(provider: string, model: string | undefined): boolean {
  return (
    provider === Providers.ANTHROPIC &&
    /claude-(?:opus|sonnet|haiku|fable|mythos)-(?:[4-9]|\d\d)/.test(model ?? '')
  );
}

const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** The definition as the provider takes it, or nothing when it would refuse the whole request for it. */
function deferredTool({ name, description, parameters }: LCTool): Tool | undefined {
  const schema = (parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  if (
    !TOOL_NAME.test(name) ||
    schema.oneOf != null ||
    schema.anyOf != null ||
    schema.allOf != null
  ) {
    return undefined;
  }
  return {
    name,
    description: description ?? '',
    input_schema: { ...schema, type: 'object' },
    defer_loading: true,
  };
}

const textOf = (content: string | Block[] | undefined): string =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

/** The text the messages carry from `index` to the next assistant one: a skill loaded in this turn has its body there. */
function textAfter(messages: NonNullable<Body['messages']>, index: number): string {
  const texts: string[] = [];
  for (let i = index; i < messages.length && messages[i].role === 'user'; i++) {
    texts.push(textOf(messages[i].content));
  }
  return texts.join('\n');
}

/**
 * The request with the deferred tools listed and referred to. A tool the SDK bound that no result refers to (the history was
 * compacted, or a resumed run lost which skill loaded it) stays listed as it was, or the model would lose it.
 */
export function deferOnWire(
  body: Body,
  loading: DeferredLoading,
  tools: ReadonlyMap<string, Tool>,
): Body {
  const { messages } = body;
  if (messages == null || !body.tools?.some((tool) => tool.name === Constants.TOOL_SEARCH)) {
    return body;
  }
  const calls = new Map<string, string>();
  const referenced = new Set<string>();
  const rewritten = messages.map((message, index) => {
    if (typeof message.content === 'string') {
      return message;
    }
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool_use' && block.id != null && block.name != null) {
          calls.set(block.id, block.name);
        }
      }
      return message;
    }
    const content = message.content.map((block) => {
      const id = block.tool_use_id;
      const call = block.type === 'tool_result' && id != null ? calls.get(id) : undefined;
      if (id == null || block.is_error === true) {
        return block;
      }
      let names: Iterable<string> = [];
      if (call === Constants.TOOL_SEARCH) {
        names = loading.foundNames(textOf(block.content));
      } else if (call === Constants.SKILL_TOOL) {
        names = [
          ...(loading.loadedBySkillCall.get(id) ?? []),
          ...loading.skillNames(textAfter(messages, index)),
        ];
      }
      const known = [...new Set(names)].filter((name) => tools.has(name));
      if (known.length === 0) {
        return block;
      }
      known.forEach((name) => referenced.add(name));
      /** A result that refers to tools holds nothing else: the provider refuses the two together. */
      return {
        ...block,
        content: known.map((name) => ({ type: 'tool_reference', tool_name: name })),
      };
    });
    return { ...message, content };
  });

  const listed: Tool[] = [];
  const unreferenced = new Set<string>();
  for (const tool of body.tools) {
    const name = tool.name ?? '';
    if (!tools.has(name)) {
      listed.push(tool);
    } else if (!referenced.has(name)) {
      listed.push(tool);
      unreferenced.add(name);
    } else if (tool.cache_control != null && listed.length > 0) {
      /** The list's cache marker stays on what is now its last loaded tool. */
      listed[listed.length - 1] = {
        ...listed[listed.length - 1],
        cache_control: tool.cache_control,
      };
    }
  }
  for (const [name, tool] of tools) {
    if (!unreferenced.has(name)) {
      listed.push(tool);
    }
  }
  return { ...body, tools: listed, messages: rewritten };
}

/**
 * The model client's `fetch`, rewriting each Messages request. A request the provider refuses as written this way is sent again as
 * the SDK wrote it: a schema or a gateway that does not take deferred tools costs the cache, never the answer.
 */
export function createDeferredLoadingFetch(loading: DeferredLoading, base: Fetch = fetch): Fetch {
  const tools = new Map<string, Tool>();
  for (const definition of [...loading.definitions].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const tool = deferredTool(definition);
    if (tool != null) {
      tools.set(definition.name, tool);
    }
  }
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (tools.size === 0 || typeof init?.body !== 'string' || !/\/messages(\?|$)/.test(url)) {
      return base(input, init);
    }
    const body = JSON.stringify(deferOnWire(JSON.parse(init.body) as Body, loading, tools));
    const response = await base(input, { ...init, body });
    if (response.status !== 400) {
      return response;
    }
    logger.warn(
      `[deferredLoading] The provider refused the request with deferred tools, sending it without: ${(await response.text()).slice(0, 300)}`,
    );
    return base(input, init);
  };
}

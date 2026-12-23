/**
 * TENANT-ONLY (LOR-1697): Anthropic's own deferred loading, put on the wire. A tool added to the list in the middle of a chat moves
 * everything the prompt cache holds after the list. A tool sent with `defer_loading` does not: it is no part of the cached prefix
 * and costs nothing until a `tool_reference` in a tool result shows it, at that point of the history. The agents SDK sends neither,
 * so the request is rewritten as it leaves: a tool found by `tool_search` (or named by a skill) is listed as deferred, and the
 * result that loaded it refers to it. Only the first deferred tool of a list moves the cache on some models, so one placeholder is
 * on every request from the first. What the SDK binds, and what runs a call, stay as they were.
 */
import { logger } from '@librechat/data-schemas';
import { Constants, Providers } from '@librechat/agents';
import type { LCTool } from '@librechat/agents';
import {
  SUBSCRIPTION_AWAY_CODE,
  SUBSCRIPTION_ACCOUNT_CODE,
  subscriptionKindOf,
} from '~/utils/subscriptionPrefix';

/** What the answer of a `skill` call says before the tools it loaded (`discoveryRestore.ts`). */
export const SKILL_LOADED_LINE = 'Loaded with it, call them directly: ';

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

/**
 * Claude 4 and later, on Anthropic's own address or a subscription model (served by the subscription proxy, which passes the
 * fields through). A gateway behind any other `baseURL` is not sent `defer_loading`, and no other provider is.
 */
export function supportsDeferredLoading({
  provider,
  endpoint,
  model,
  baseURL,
}: {
  provider: string;
  endpoint?: string | null;
  model?: string;
  baseURL?: string;
}): boolean {
  return (
    provider === Providers.ANTHROPIC &&
    /claude-(?:opus|sonnet|haiku|fable|mythos)-(?:[4-9]|\d\d)/.test(model ?? '') &&
    (!baseURL ||
      subscriptionKindOf(endpoint, model) === 'subscription' ||
      /^https:\/\/api\.anthropic\.com(?:[:/]|$)/.test(baseURL))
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

/** Deferred and never referred to, so the model is never shown it: it is there for the list to hold a deferred tool already. */
const PLACEHOLDER: Tool = {
  name: 'deferred_placeholder',
  description: 'Not a tool to call.',
  input_schema: { type: 'object', properties: {} },
  defer_loading: true,
};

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
 * The request with the loaded tools listed as deferred and referred to, in the order the history first refers to them. A tool the
 * SDK bound that no result refers to (the history was compacted, or a resumed run lost which skill loaded it) stays listed as it
 * was, or the model would lose it.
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
    /** Said beside the results, since a result that refers to tools holds no words. */
    const said: Block[] = [];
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
      const line =
        call === Constants.SKILL_TOOL
          ? textOf(block.content)
              .split('\n')
              .find((text) => text.startsWith(SKILL_LOADED_LINE))
          : undefined;
      if (line != null) {
        said.push({ type: 'text', text: line });
      }
      /** A result that refers to tools holds nothing else: the provider refuses the two together. */
      return {
        ...block,
        content: known.map((name) => ({ type: 'tool_reference', tool_name: name })),
      };
    });
    return { ...message, content: said.length > 0 ? [...content, ...said] : content };
  });

  const listed: Tool[] = [];
  for (const tool of body.tools) {
    if (!referenced.has(tool.name ?? '')) {
      listed.push(tool);
    } else if (tool.cache_control != null && listed.length > 0) {
      /** The list's cache marker stays on what is now its last loaded tool. */
      listed[listed.length - 1] = {
        ...listed[listed.length - 1],
        cache_control: tool.cache_control,
      };
    }
  }
  listed.push(PLACEHOLDER);
  for (const name of referenced) {
    listed.push(tools.get(name) as Tool);
  }
  return { ...body, tools: listed, messages: rewritten };
}

/** The tool a refusal names, by its place in the list (`tools.12.custom.input_schema`) or by name. */
function namedTool(refusal: string, sent: readonly Tool[] = []): string | undefined {
  const place = /tools\.(\d+)\./.exec(refusal);
  return place != null
    ? sent[Number(place[1])]?.name
    : /[Tt]ool (?:reference )?\\?['"`]([A-Za-z0-9_-]+)/.exec(refusal)?.[1];
}

/** How many refused tools one request leaves out before it gives the rewrite up. */
const MAX_LEFT_OUT = 5;

const built = new WeakMap<Fetch, { loading: DeferredLoading; base: Fetch }>();

/**
 * The model client's `fetch`, rewriting each Messages request. A tool the provider names as invalid is left out from then on. A
 * request it refuses for the rewrite alone (the same one goes through as the SDK wrote it) turns the rewrite off for the run: a
 * gateway that does not take deferred tools costs the cache, never the answer.
 */
export function createDeferredLoadingFetch(loading: DeferredLoading, base: Fetch = fetch): Fetch {
  const tools = new Map<string, Tool>();
  for (const definition of loading.definitions) {
    const tool = deferredTool(definition);
    if (tool != null) {
      tools.set(definition.name, tool);
    }
  }
  let refused = false;
  const deferring: Fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (refused || typeof init?.body !== 'string' || !/\/messages(\?|$)/.test(url)) {
      return base(input, init);
    }
    const body = JSON.parse(init.body) as Body;
    for (let leftOut = 0; tools.size > 0; leftOut++) {
      const sent = deferOnWire(body, loading, tools);
      const response = await base(input, { ...init, body: JSON.stringify(sent) });
      if (response.status !== 400) {
        return response;
      }
      const refusal = await response.clone().text();
      /** The person has no account for the model, or nothing serves it now: nothing to do with the tools. */
      if (refusal.includes(SUBSCRIPTION_ACCOUNT_CODE) || refusal.includes(SUBSCRIPTION_AWAY_CODE)) {
        return response;
      }
      const name = namedTool(refusal, sent.tools);
      if (name == null || leftOut >= MAX_LEFT_OUT || !tools.delete(name)) {
        const plain = await base(input, init);
        /** Refused either way (a prompt too long, say) is not about the rewrite. */
        if (plain.ok) {
          refused = true;
          logger.warn(
            `[deferredLoading] The provider refused the request with ${sent.tools?.filter((tool) => tool.defer_loading).length} deferred tools, so this run goes without: ${refusal.slice(0, 300)}`,
          );
        }
        return plain;
      }
      logger.warn(
        `[deferredLoading] The provider refused the tool ${name}, left out of the deferred ones: ${refusal.slice(0, 300)}`,
      );
    }
    return base(input, init);
  };
  built.set(deferring, { loading, base });
  return deferring;
}

/** The same client `fetch` over other definitions, for a child that reuses its parent's client with other tools. */
export function withDeferredDefinitions(
  client: Fetch | undefined,
  change: (definitions: readonly LCTool[]) => readonly LCTool[],
): Fetch | undefined {
  const from = client == null ? undefined : built.get(client);
  return from == null
    ? client
    : createDeferredLoadingFetch(
        { ...from.loading, definitions: change(from.loading.definitions) },
        from.base,
      );
}

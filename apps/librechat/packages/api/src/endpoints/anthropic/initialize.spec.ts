import { EModelEndpoint } from 'librechat-data-provider';
import type { AnthropicClientOptions } from '@librechat/agents';
import type { BaseInitializeParams, ServerRequest } from '~/types';
import { FINE_GRAINED_TOOL_STREAMING_BETA } from './helpers';
import { setTenantPlaceholderResolver } from '~/utils/tenantPlaceholders';
import { initializeAnthropic } from './initialize';

const getDefaultHeaders = (llmConfig: unknown): Record<string, string> =>
  ((llmConfig as AnthropicClientOptions).clientOptions?.defaultHeaders ?? {}) as Record<
    string,
    string
  >;

function createParams(
  endpointsConfig: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
): { params: BaseInitializeParams; restore: () => void } {
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    savedEnv[key] = process.env[key];
  }
  Object.assign(process.env, env);

  const params: BaseInitializeParams = {
    req: {
      user: { id: 'user-42' },
      body: { conversationId: 'convo-xyz' },
      config: { endpoints: endpointsConfig },
    } as unknown as ServerRequest,
    endpoint: EModelEndpoint.anthropic,
    model_parameters: { model: 'claude-sonnet-4-5' },
    db: {
      getUserKey: jest.fn(),
      getUserKeyValues: jest.fn(),
    },
  };

  const restore = () => {
    for (const key of Object.keys(env)) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  };

  return { params, restore };
}

describe('initializeAnthropic – custom headers', () => {
  it('threads configured headers into clientOptions.defaultHeaders without resolving placeholders', async () => {
    const { params, restore } = createParams(
      {
        [EModelEndpoint.anthropic]: {
          headers: { 'X-Conversation-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
        },
      },
      { ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_REVERSE_PROXY: 'https://gateway.example.com' },
    );

    try {
      const result = await initializeAnthropic(params);
      const defaultHeaders = getDefaultHeaders(result.llmConfig);
      /** Placeholder kept intact — resolved at request time, not init time */
      expect(defaultHeaders['X-Conversation-Id']).toBe('{{LIBRECHAT_BODY_CONVERSATIONID}}');
      /** Provider-managed beta header preserved alongside the custom header */
      expect(defaultHeaders['anthropic-beta']).toBe(FINE_GRAINED_TOOL_STREAMING_BETA);
      /** Reverse proxy still wired through native Anthropic config */
      expect(result.llmConfig).toHaveProperty('anthropicApiUrl', 'https://gateway.example.com');
    } finally {
      restore();
    }
  });

  it('merges endpoints.all headers beneath endpoint-specific headers', async () => {
    const { params, restore } = createParams(
      {
        all: { headers: { 'X-Common': 'all', 'X-Override': 'all' } },
        [EModelEndpoint.anthropic]: { headers: { 'X-Override': 'anthropic' } },
      },
      { ANTHROPIC_API_KEY: 'sk-ant-test' },
    );

    try {
      const result = await initializeAnthropic(params);
      const defaultHeaders = getDefaultHeaders(result.llmConfig);
      expect(defaultHeaders['X-Common']).toBe('all');
      expect(defaultHeaders['X-Override']).toBe('anthropic');
    } finally {
      restore();
    }
  });

  it('leaves defaultHeaders provider-managed when no custom headers are configured', async () => {
    const { params, restore } = createParams(
      { [EModelEndpoint.anthropic]: {} },
      { ANTHROPIC_API_KEY: 'sk-ant-test' },
    );

    try {
      const result = await initializeAnthropic(params);
      expect(getDefaultHeaders(result.llmConfig)).toEqual({
        'anthropic-beta': FINE_GRAINED_TOOL_STREAMING_BETA,
      });
    } finally {
      restore();
    }
  });
});

describe('initializeAnthropic – subscription prefix', () => {
  const PREFIX = 'uddc35e7efcbf02b66ad6e2d7';
  const env = {
    ANTHROPIC_API_KEY: 'unused-see-subscription-proxy',
    ANTHROPIC_REVERSE_PROXY: 'http://127.0.0.1:8331',
    TENANT_SETTINGS_URL: 'http://127.0.0.1:8340',
    TENANT_SETTINGS_API_KEY: 'settings-key',
    TENANT_MODEL_PROVIDERS: JSON.stringify({
      anthropic: {
        'claude-opus-4-8': {
          providerId: 'claude',
          providerKind: 'subscription',
          service: 'claude',
        },
        'claude-sonnet-4-5': { providerId: 'gateway', providerKind: 'anthropic' },
      },
    }),
  };

  const message = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-4-8',
    content: [{ type: 'text', text: 'hello' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };

  const realFetch = globalThis.fetch;
  let wire: jest.Mock;

  beforeEach(() => {
    /** The api's signer of the person's identity. */
    setTenantPlaceholderResolver(() => 'signed');
    wire = jest.fn(
      async () =>
        new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json' } }),
    );
    /** The Settings service's answer to "which accounts may this person's turn use" is stood in for; everything else is the wire. */
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:8340/v1/accounts/own-key')) {
        return new Response(JSON.stringify({ own: false }));
      }
      return String(input).startsWith('http://127.0.0.1:8340/v1/accounts/route')
        ? new Response(JSON.stringify({ accounts: [{ id: 'claude-ada.json', prefix: PREFIX }] }))
        : wire(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setTenantPlaceholderResolver();
  });

  /** One real `ChatAnthropic` call built from the options the endpoint returns; only the network (`globalThis.fetch`) is stubbed. */
  async function invoke(
    model: string,
    user: object | null = { id: 'user-1', email: 'ada@example.com' },
  ) {
    const { params, restore } = createParams({ [EModelEndpoint.anthropic]: {} }, env);
    params.model_parameters = {
      model,
      promptCache: true,
      thinking: true,
      thinkingBudget: 2048,
      web_search: false,
    };
    (params.req as unknown as { user: object | null }).user = user;
    try {
      const result = await initializeAnthropic(params);
      const { ChatAnthropic } = await import('@langchain/anthropic');
      const llm = new ChatAnthropic({
        ...(result.llmConfig as object),
        streaming: false,
        maxTokens: 4096,
      } as ConstructorParameters<typeof ChatAnthropic>[0]);
      return await llm.invoke('hi').then(
        (value) => ({ value, error: undefined }),
        (error: Error) => ({ value: undefined, error }),
      );
    } finally {
      restore();
    }
  }

  const sent = (call = 0) => {
    const [url, init] = wire.mock.calls[call] as [string, RequestInit];
    return { url: String(url), body: JSON.parse(init.body as string) as Record<string, unknown> };
  };

  it('prefixes the model of the real Anthropic request and keeps the own parameters of the endpoint', async () => {
    const { value, error } = await invoke('claude-opus-4-8');
    expect(error).toBeUndefined();
    expect(value?.content).toBe('hello');
    const { url, body } = sent();
    expect(url).toBe('http://127.0.0.1:8331/v1/messages');
    expect(body.model).toBe(`${PREFIX}/claude-opus-4-8`);
    /** Opus 4.8 thinks adaptively: the endpoint's own parameters reach the wire, only `model` differs. */
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(body.tools).toBeUndefined();
  });

  it('sends a model of another kind on the same endpoint as it is', async () => {
    await invoke('claude-sonnet-4-5');
    expect(sent().body.model).toBe('claude-sonnet-4-5');
  });

  it('shows the person the one clear text, and sends nothing, with no session user', async () => {
    const { error } = await invoke('claude-opus-4-8', null);
    expect(error?.message).toContain('Settings, Models and accounts');
    expect(error?.message).not.toContain(PREFIX);
    expect(wire).not.toHaveBeenCalled();
  });

  it('shows the person the one clear text when the proxy has no account for the prefix', async () => {
    wire.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `unknown provider for model ${PREFIX}/claude-opus-4-8`,
          },
        }),
        { status: 404 },
      ),
    );
    const { error } = await invoke('claude-opus-4-8');
    expect(error?.message).toContain('Settings, Models and accounts');
    expect(error?.message).not.toContain('unknown provider');
    expect(error?.message).not.toContain(PREFIX);
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it('leaves an endpoint without a subscription model without a fetch', async () => {
    const { params, restore } = createParams(
      { [EModelEndpoint.anthropic]: {} },
      { ...env, TENANT_MODEL_PROVIDERS: JSON.stringify({ openAI: {} }) },
    );
    try {
      const result = await initializeAnthropic(params);
      expect((result.llmConfig as AnthropicClientOptions).clientOptions?.fetch).toBeUndefined();
    } finally {
      restore();
    }
  });
});

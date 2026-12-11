import OpenAI from 'openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { SUBSCRIPTION_ACCOUNT_CODE, subscriptionFetch } from '~/utils/subscriptionPrefix';
import { createTerminalRunErrorObserver } from './terminal';

/**
 * A person with no account given to them, on a `subscription` model: the head refuses before anything is sent (a 400 whose body
 * is the clear text and `subscription_account_missing`). The stored error of the turn must keep that code, never the generic
 * `upstream_model_error` 400 the client reads as "the provider failed".
 */
describe('a turn refused for want of a subscription account', () => {
  const saved = process.env.TENANT_MODEL_PROVIDERS;
  const user = { id: 'user-1', email: 'ada@example.com' };

  beforeEach(() => {
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      anthropic: {
        'claude-opus-4-8': {
          providerId: 'claude',
          providerKind: 'subscription',
          service: 'claude',
        },
      },
      chatgpt: {
        'gpt-5-codex': { providerId: 'chatgpt', providerKind: 'subscription', service: 'codex' },
      },
    });
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.TENANT_MODEL_PROVIDERS;
    } else {
      process.env.TENANT_MODEL_PROVIDERS = saved;
    }
  });

  /** The Settings service names no account for the person; nothing may reach the proxy. */
  const refusing = (endpoint: string) => {
    const wire = jest.fn(async () => new Response('{}'));
    const fetch = subscriptionFetch({
      endpoint,
      user,
      baseFetch: wire,
      routes: async () => [],
    })!;
    return { fetch, wire };
  };

  const storedText = (error: unknown) => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
    });
    observer.modelCallback.handleLLMError(error);
    return observer.getUserFacingError(
      new Error('graph failed', { cause: error }),
      () => 'fallback',
    );
  };

  const expectCode = (text: string) => {
    expect(text).not.toContain('upstream_model_error');
    expect(JSON.parse(text.slice(text.indexOf('\n') + 1))).toEqual({
      type: SUBSCRIPTION_ACCOUNT_CODE,
    });
  };

  it('keeps the code of the refusal through the Anthropic client (a Claude plan)', async () => {
    const { fetch, wire } = refusing('anthropic');
    const llm = new ChatAnthropic({
      model: 'claude-opus-4-8',
      apiKey: 'unused',
      maxRetries: 0,
      clientOptions: { fetch },
    } as ConstructorParameters<typeof ChatAnthropic>[0]);

    const error = await llm.invoke('hi').then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeDefined();
    expect(wire).not.toHaveBeenCalled();
    expectCode(storedText(error));
  });

  it('keeps the code of the refusal through the OpenAI client (a ChatGPT plan)', async () => {
    const { fetch, wire } = refusing('chatgpt');
    const client = new OpenAI({
      apiKey: 'unused',
      baseURL: 'http://127.0.0.1:8331/v1',
      maxRetries: 0,
      fetch,
    });

    const error = await client.chat.completions
      .create({ model: 'gpt-5-codex', messages: [{ role: 'user', content: 'hi' }] })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeDefined();
    expect(wire).not.toHaveBeenCalled();
    expectCode(storedText(error));
  });

  it('still reports any other 400 of a provider as the generic upstream error', () => {
    const providerError = Object.assign(new Error('400 bad request'), {
      status: 400,
      error: { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } },
    });

    expect(storedText(providerError)).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({ type: 'upstream_model_error', status: 400 }),
    );
  });
});

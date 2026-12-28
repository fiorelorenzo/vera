/**
 * TENANT-ONLY. A person account (`PERSON`) never spends the installation's money. The walk reads the sources for whatever builds a model
 * client, calls a paid model service or reads an installation key, fails on a file it does not know, and calls each builder as a person account
 * with no key of their own, every address pointed at a model double: the typed refusal, and not one call.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const LIBRECHAT = path.resolve(__dirname, '../../../..');
const ROOTS = ['api', 'packages/api/src'];
const SKIPPED_DIRS =
  /^(node_modules|dist|__tests__|__mocks__|__test-utils__|test|specs|coverage|logs|data|uploads)$/;
const SOURCE = /\.(js|ts|mjs|cjs)$/;
const SPEC = /\.(spec|test)\.|\.d\.ts$|\.fixtures?\./;

/** What marks a file as building a model client, calling a paid model service or reading an installation key. */
const BUILDS = [
  /new (OpenAI|AzureOpenAI|Anthropic|AnthropicVertex|GoogleGenAI|GoogleGenerativeAI)\(/,
  /\b(initializeModel|Run\.create|getProviderConfig|getOpenAIConfig|getAnthropicLLMConfig|getLLMConfig|getGoogleConfig)\(/,
  /\.getOptions\(\{/,
  /function initialize(OpenAI|Anthropic|Google|Custom|Bedrock)\(/,
  /audio\/(speech|transcriptions)|text-to-speech/,
  /:generateContent|\/embed`/,
  /\}(\/v1)?\/(chat\/completions|messages|responses|query)[`?]/,
  /new (AzureChatOpenAI|Chat\w+|\w*Embeddings)\(/,
  /\b(createCodeExecutionTool|createBashExecutionTool)\(/,
  /process\.env\.\w*(OPENAI|ANTHROPIC|GOOGLE|GEMINI|ASSISTANTS|AZURE|BEDROCK|IMAGE_GEN|DALLE|FLUX|SD_|OCR|MISTRAL|SERPER|TAVILY|SUBSCRIPTION_PROXY)\w*KEY\b/,
  /uploadMistralOCR\b|loadAuthValues\(\{|loadWebSearchAuth\(\{/,
];

const BY_OPTIONS =
  'takes the options an endpoint initializer built (`getOptions`), which are called below';
const NO_CALL = 'reads configuration or lists models: no model is asked';

/** Every file the walk finds, and either the case below that calls it as a person account or why no case is needed. */
const KNOWN = {
  'api/app/clients/tools/structured/FluxAPI.js': { calls: 1, called: 'paid tools' },
  'api/app/clients/tools/structured/GeminiImageGen.js': { calls: 3, called: 'paid tools' },
  'api/app/clients/tools/structured/OpenAIImageTools.js': { calls: 4, called: 'paid tools' },
  'api/app/clients/tools/util/handleTools.js': { calls: 5, called: 'paid tools' },
  'api/server/controllers/agents/client.js': { calls: 5, because: BY_OPTIONS },
  'api/server/controllers/tools.js': { calls: 1, because: NO_CALL },
  'api/server/middleware/moderateText.js': {
    calls: 1,
    because: 'the moderation endpoint is free of charge',
  },
  'api/server/routes/codeModels.js': { calls: 3, because: BY_OPTIONS },
  'api/server/services/Config/EndpointService.js': { calls: 2, because: NO_CALL },
  'api/server/services/Endpoints/agents/initialize.js': { calls: 1, because: NO_CALL },
  'api/server/services/Endpoints/assistants/initalize.js': { calls: 1, called: 'assistants' },
  'api/server/services/Endpoints/azureAssistants/initialize.js': {
    calls: 1,
    called: 'Azure assistants',
  },
  'api/server/services/Files/Audio/STTService.js': { calls: 2, called: 'speech to text' },
  'api/server/services/Files/Audio/TTSService.js': { calls: 3, called: 'text to speech' },
  'api/server/services/Files/VectorDB/crud.js': { calls: 1, called: 'embeddings' },
  'api/server/services/Files/strategies.js': {
    calls: 2,
    because: '`process.js` picks no configured OCR for a person account (`process.spec.js`)',
  },
  'api/server/services/ToolService.js': { calls: 1, called: 'code execution' },
  'api/server/services/firstMinutes.js': { calls: 2, because: BY_OPTIONS },
  'api/server/services/quickPrompts/model.js': { calls: 3, because: BY_OPTIONS },
  'api/server/utils/sendEmail.js': { calls: 1, because: 'mail: no model' },
  'api/strategies/googleStrategy.js': { calls: 2, because: 'sign-in with Google: no model' },
  'packages/api/src/agents/activityLabels/host.ts': { calls: 4, because: BY_OPTIONS },
  'packages/api/src/agents/activityLabels/runtime.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/agents/initialize.ts': { calls: 3, because: BY_OPTIONS },
  'packages/api/src/agents/memory.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/agents/remoteSdk/client.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/agents/run.ts': { calls: 8, called: 'summaries' },
  'packages/api/src/endpoints/anthropic/initialize.ts': { calls: 2, called: 'Anthropic' },
  'packages/api/src/endpoints/anthropic/llm.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/endpoints/anthropic/vertex.ts': { calls: 1, called: 'Anthropic on Vertex' },
  'packages/api/src/endpoints/bedrock/initialize.ts': { calls: 1, called: 'Bedrock' },
  'packages/api/src/endpoints/config/endpoints.ts': { calls: 1, because: NO_CALL },
  'packages/api/src/endpoints/config/providers.ts': { calls: 2, called: 'OpenAI' },
  'packages/api/src/endpoints/config/responses.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/endpoints/custom/initialize.ts': { calls: 3, called: 'a custom endpoint' },
  'packages/api/src/endpoints/google/initialize.ts': { calls: 2, called: 'Google' },
  'packages/api/src/endpoints/google/llm.ts': { calls: 1, because: BY_OPTIONS },
  'packages/api/src/endpoints/models.ts': { calls: 3, because: NO_CALL },
  'packages/api/src/endpoints/openai/config.ts': { calls: 3, because: BY_OPTIONS },
  'packages/api/src/endpoints/ownVendor.ts': { calls: 3, called: 'OpenAI' },
  'packages/api/src/endpoints/openai/initialize.ts': { calls: 2, called: 'OpenAI' },
  'packages/api/src/files/mistral/crud.ts': {
    calls: 2,
    because: '`process.js` picks no configured OCR for a person account (`process.spec.js`)',
  },
  'packages/api/src/files/provision/service.ts': {
    calls: 1,
    because: 'sends files to the code sandbox; embeddings go through `uploadVectors`',
  },
  'packages/api/src/files/rag.ts': { calls: 1, called: 'document search' },
  'packages/api/src/files/rag/context.ts': { calls: 1, called: 'document search' },
  'packages/api/src/files/rag/search.ts': { calls: 1, called: 'document search' },
  'packages/api/src/tools/pictures/generate.ts': { calls: 2, called: 'pictures' },
  'packages/api/src/utils/azure.ts': { calls: 2, because: NO_CALL },
  'packages/api/src/web/web.ts': { calls: 4, called: 'paid tools' },
};

function builders(dir, found) {
  for (const entry of fs.readdirSync(path.join(LIBRECHAT, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.test(entry.name)) {
        builders(file, found);
      }
    } else if (SOURCE.test(entry.name) && !SPEC.test(entry.name)) {
      const code = fs
        .readFileSync(path.join(LIBRECHAT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      const calls = BUILDS.reduce(
        (sum, mark) => sum + (code.match(new RegExp(mark.source, 'g'))?.length ?? 0),
        0,
      );
      if (calls > 0) {
        found[file] = calls;
      }
    }
  }
  return found;
}

const INSTALLATION = 'sk-installation';
const NEEDED = /own_key_needed/;
const uid = '6'.repeat(24);
const person = () => ({ id: uid, email: 'pat@outside.test', role: 'PERSON' });

/** The model double: every provider's address, the Settings service's question about a key, and a record of what reached it. */
let double;
let base;
let modelCalls;
let keyAnswer;
let mongo;
const saved = { ...process.env };

beforeAll(async () => {
  double = http.createServer((req, res) => {
    const settings = req.url.startsWith('/v1/accounts/');
    if (!settings) {
      modelCalls.push(req.url);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(settings ? keyAnswer : {}));
  });
  await new Promise((resolve) => double.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${double.address().port}`;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  require('~/db/models');
  require('@librechat/api');
  await mongoose.models.User.collection.insertOne({
    _id: new mongoose.Types.ObjectId(uid),
    email: person().email,
    role: 'PERSON',
  });
  Object.assign(process.env, {
    TENANT_SETTINGS_URL: base,
    TENANT_SETTINGS_API_KEY: 'service-bearer',
    TENANT_MODEL_PROVIDERS: JSON.stringify({
      openAI: { 'gpt-5': { providerId: 'openai', providerKind: 'openai' } },
      anthropic: { 'claude-sonnet-5': { providerId: 'claude', providerKind: 'anthropic' } },
      google: { 'gemini-3-pro': { providerId: 'gemini', providerKind: 'google' } },
      Gateway: { 'm-1': { providerId: 'gateway', providerKind: 'openai-compatible' } },
    }),
    OPENAI_API_KEY: INSTALLATION,
    ANTHROPIC_API_KEY: INSTALLATION,
    GOOGLE_KEY: INSTALLATION,
    GEMINI_API_KEY: INSTALLATION,
    AZURE_API_KEY: INSTALLATION,
    ASSISTANTS_API_KEY: INSTALLATION,
    AZURE_ASSISTANTS_API_KEY: INSTALLATION,
    IMAGE_GEN_OAI_API_KEY: INSTALLATION,
    TAVILY_API_KEY: INSTALLATION,
    OPENAI_REVERSE_PROXY: `${base}/v1`,
    ANTHROPIC_REVERSE_PROXY: base,
    GOOGLE_REVERSE_PROXY: base,
    ASSISTANTS_BASE_URL: `${base}/v1`,
    RAG_API_URL: base,
  });
}, 180_000);

afterAll(async () => {
  process.env = saved;
  await mongoose.disconnect();
  await mongo.stop();
  await new Promise((resolve) => double.close(resolve));
});

beforeEach(() => {
  modelCalls = [];
  keyAnswer = { own: false };
  delete process.env.ANTHROPIC_USE_VERTEX;
});

const endpoints = () => ({
  custom: [
    { name: 'Gateway', apiKey: INSTALLATION, baseURL: `${base}/v1`, models: { default: ['m-1'] } },
    {
      name: 'Typed',
      apiKey: 'user_provided',
      baseURL: `${base}/v1`,
      models: { default: ['m-1'] },
    },
  ],
});

const request = (user) => ({ user, body: {}, config: { endpoints: endpoints() } });

/** The options of a model client, as every turn, title, label, quick prompt and memory pass asks for them. */
const options = (provider, model, user = person()) => {
  const { getProviderConfig } = require('@librechat/api');
  const req = request(user);
  return getProviderConfig({ provider, appConfig: req.config }).getOptions({
    req,
    endpoint: provider,
    model_parameters: { model },
    db: {
      getUserKey: async () => 'typed',
      getUserKeyValues: async () => ({ apiKey: 'typed' }),
    },
  });
};

const response = () => {
  const res = { headersSent: false, body: undefined, code: 200 };
  res.status = (code) => ((res.code = code), res);
  res.json = (body) => ((res.body = body), res);
  res.setHeader = () => res;
  res.send = res.json;
  res.on = () => res;
  return res;
};

const refusedOverHttp = async (call) => {
  const res = response();
  await call(res);
  expect(res.code).toBe(403);
  expect(res.body).toEqual({ type: 'own_key_needed' });
};

const PAID_TOOLS = [
  'image_gen_oai',
  'gemini_image_gen',
  'web_search',
  'flux',
  'google',
  'tavily_search_results_json',
  'wolfram',
  'open_weather',
  'stable-diffusion',
  'azure-ai-search',
  'traversaal_search',
  'file_search',
  'execute_code',
];

/** How each builder is called as a person account with no key: it must refuse with `own_key_needed`. */
const CASES = {
  OpenAI: async () => {
    await expect(options('openAI', 'gpt-5')).rejects.toThrow(NEEDED);
    await expect(options('azureOpenAI', 'gpt-5')).rejects.toThrow(NEEDED);
  },
  Anthropic: () => expect(options('anthropic', 'claude-sonnet-5')).rejects.toThrow(NEEDED),
  'Anthropic on Vertex': () => {
    process.env.ANTHROPIC_USE_VERTEX = 'true';
    return expect(options('anthropic', 'claude-sonnet-5')).rejects.toThrow(NEEDED);
  },
  Google: async () => {
    await expect(options('google', 'gemini-3-pro')).rejects.toThrow(NEEDED);
    await expect(options('vertexai', 'gemini-3-pro')).rejects.toThrow(NEEDED);
  },
  Bedrock: () => expect(options('bedrock', 'anthropic.claude-sonnet-5')).rejects.toThrow(NEEDED),
  'a custom endpoint': async () => {
    await expect(options('Gateway', 'm-1')).rejects.toThrow(NEEDED);
    await expect(options('Typed', 'm-1')).rejects.toThrow(NEEDED);
  },
  /* The installation's summary settings name a provider, a model, a key and an address: none of it is a person account's. */
  summaries: async () => {
    const { createRun } = require('@librechat/api');
    const { Run } = require('@librechat/agents');
    const create = jest.spyOn(Run, 'create');
    await createRun({
      agents: [
        {
          id: 'agent_vera',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          model_parameters: { model: 'claude-sonnet-5' },
          tools: [],
        },
      ],
      summarizationConfig: {
        provider: 'Gateway',
        model: 'm-1',
        parameters: { baseURL: base, apiKey: INSTALLATION },
      },
      user: person(),
      appConfig: { endpoints: endpoints() },
      signal: new AbortController().signal,
    });
    const [{ summarizationConfig }] = create.mock.calls[0][0].graphConfig.agents;
    create.mockRestore();
    expect(summarizationConfig).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5' });
    const said = JSON.stringify(summarizationConfig);
    expect(said).not.toContain(INSTALLATION);
    expect(said).not.toContain(base);
  },
  assistants: () =>
    expect(
      require('~/server/services/Endpoints/assistants/initalize')({
        req: request(person()),
        res: response(),
        version: 'v2',
      }),
    ).rejects.toThrow(NEEDED),
  'Azure assistants': () =>
    expect(
      require('~/server/services/Endpoints/azureAssistants/initialize')({
        req: request(person()),
        res: response(),
        version: 'v2',
      }),
    ).rejects.toThrow(NEEDED),
  'speech to text': async () => {
    const { STTService } = require('~/server/services/Files/Audio/STTService');
    const service = await STTService.getInstance();
    await expect(service.getProviderSchema(request(person()))).rejects.toThrow(NEEDED);
    await refusedOverHttp((res) =>
      service.processSpeechToText(
        { ...request(person()), file: { path: path.join(__dirname, 'no-such-audio') } },
        res,
      ),
    );
  },
  'text to speech': async () => {
    const { TTSService } = require('~/server/services/Files/Audio/TTSService');
    const service = await TTSService.getInstance();
    const req = { ...request(person()), body: { input: 'Hello', messageId: 'm1' } };
    await refusedOverHttp((res) => service.processTextToSpeech(req, res));
    await refusedOverHttp((res) => service.streamAudio(req, res));
  },
  embeddings: () => {
    const { uploadVectors } = require('~/server/services/Files/VectorDB/crud');
    return expect(
      uploadVectors({ req: request(person()), file: { path: __filename }, file_id: 'f1' }),
    ).rejects.toThrow(NEEDED);
  },
  'paid tools': async () => {
    const { loadTools } = require('~/app/clients/tools/util/handleTools');
    for (const tool of PAID_TOOLS) {
      await expect(
        loadTools({
          user: uid,
          tools: [tool],
          options: { req: request(person()) },
          webSearch: {},
        }),
      ).rejects.toThrow(NEEDED);
    }
  },
  'code execution': () => {
    const { getCodeApiAuthHeaders } = require('@librechat/api');
    return expect(getCodeApiAuthHeaders(request(person()))).rejects.toThrow(NEEDED);
  },
  'document search': async () => {
    const { createRagContextHandlers, hasEntityEmbeddings } = require('@librechat/api');
    await expect(
      hasEntityEmbeddings({ userId: uid, file_id: 'f1', entity_id: 'a1', query: 'boat' }),
    ).rejects.toThrow(NEEDED);
    const handlers = createRagContextHandlers({
      req: request(person()),
      userMessageContent: 'What is in it?',
      ragApiUrl: base,
      httpClient: require('axios'),
      isEnabled: () => false,
      generateShortLivedToken: () => 'token',
      logAxiosError: () => {},
    });
    await handlers.processFile({ file_id: 'f1', filename: 'a.txt', embedded: true });
    await expect(handlers.createContext()).rejects.toThrow(NEEDED);
  },
  'a person with no record': async () => {
    const stranger = { id: '7'.repeat(24), email: 'nobody@outside.test' };
    await expect(options('openAI', 'gpt-5', stranger)).rejects.toThrow(NEEDED);
    await expect(options('openAI', 'gpt-5', { email: 'no-id@outside.test' })).rejects.toThrow(
      NEEDED,
    );
  },
  pictures: async () => {
    const { createPictureTool } = require('@librechat/api');
    const said = await createPictureTool({ user: person() }).invoke({ prompt: 'a boat' });
    expect(said).toContain('add your key');
  },
};

describe('a person account never spends the installation’s money', () => {
  it('knows every file that builds a model client, calls a paid service or reads an installation key', () => {
    const found = ROOTS.reduce((files, root) => builders(root, files), {});
    /* The count is per file, so one more call in a known file is judged like a new file. */
    expect(found).toEqual(
      Object.fromEntries(Object.entries(KNOWN).map(([file, { calls }]) => [file, calls])),
    );
    for (const [file, { called, because }] of Object.entries(KNOWN)) {
      expect([file, called == null ? because != null : CASES[called] != null]).toEqual([
        file,
        true,
      ]);
    }
  });

  it.each(Object.keys(CASES))('refuses %s, and the double hears nothing', async (name) => {
    await CASES[name]();
    expect(modelCalls).toEqual([]);
  });

  it('builds their client at the vendor’s own address, with their key and nothing configured here', async () => {
    const api = require('@librechat/api');
    api.setTenantPlaceholderResolver((value) =>
      value.replace('{{VERA_IDENTITY:own-key}}', 'signed'),
    );
    await api.noteOwnKeyHolder(uid, ['vendor-openai', 'vendor-anthropic', 'vendor-google']);
    keyAnswer = { own: true, key: 'sk-pat-own' };
    process.env.ANTHROPIC_USE_VERTEX = 'true';
    const openai = await options('openAI', 'gpt-5.6');
    const anthropic = await options('anthropic', 'claude-sonnet-5');
    const google = await options('google', 'gemini-3.5-flash');
    expect(openai.configOptions.baseURL).toBe('https://api.openai.com/v1');
    expect(anthropic.llmConfig.anthropicApiUrl).toBe('https://api.anthropic.com');
    expect(anthropic.llmConfig.clientOptions.baseURL).toBe('https://api.anthropic.com');
    for (const built of [openai, anthropic, google]) {
      const said = JSON.stringify(built);
      expect(said).toContain('sk-pat-own');
      expect(said).not.toContain(INSTALLATION);
      expect(said).not.toContain(base);
    }
    await expect(options('openAI', 'gpt-5')).rejects.toThrow(NEEDED);
    /* Named without the role, the vendor's client is not the one built, so their key is sent nowhere. */
    const unnamed = { id: uid, email: person().email };
    await expect(options('openAI', 'gpt-5.6', unnamed)).rejects.toThrow(NEEDED);
    for (const vendor of ['vendor-openai', 'vendor-anthropic', 'vendor-google']) {
      await api.forgetOwnKeyHolder(uid, vendor);
    }
  });

  it('ends a turn whose key was removed in the middle of it, before the next call', async () => {
    const api = require('@librechat/api');
    const { initializeModel } = require('@librechat/agents');
    const signedFor = [];
    api.setTenantPlaceholderResolver((value, who) => {
      signedFor.push(who.role);
      return value.replace('{{VERA_IDENTITY:own-key}}', 'signed');
    });
    await api.noteOwnKeyHolder(uid, ['vendor-openai']);
    keyAnswer = { own: true, key: 'sk-pat-own' };
    const { llmConfig, configOptions } = await options('openAI', 'gpt-5.6');
    expect(llmConfig.apiKey).toBe('sk-pat-own');
    await api.forgetOwnKeyHolder(uid, 'vendor-openai');
    keyAnswer = { own: false };
    const model = initializeModel({
      provider: 'openAI',
      clientOptions: { ...llmConfig, configuration: configOptions, maxRetries: 0 },
    });
    await expect(model.invoke('Hello')).rejects.toThrow(NEEDED);
    expect(modelCalls).toEqual([]);
    /* The head signs a person account as one only when told the role. */
    expect(signedFor).toContain('PERSON');
  });
});

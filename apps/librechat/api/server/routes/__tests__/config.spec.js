jest.mock('~/cache/getLogStores');
const mockFetchFace = jest.fn();
const mockSettingsConfigured = jest.fn(() => false);
const mockFetchPicker = jest.fn();
jest.mock('~/server/services/tenantChoices', () => ({
  fetchPicker: (...args) => mockFetchPicker(...args),
  fetchFace: (...args) => mockFetchFace(...args),
  fetchInitiative: async () => null,
  settingsConfigured: () => mockSettingsConfigured(),
}));

const mockGetAppConfig = jest.fn();
jest.mock('~/server/services/Config/app', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/server/services/Config/ldap', () => ({
  getLdapConfig: jest.fn(() => null),
}));

const mockHasCapability = jest.fn();
const mockGetHeldCapabilities = jest.fn();
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
  getHeldCapabilities: (...args) => mockGetHeldCapabilities(...args),
}));

const mockGetTenantId = jest.fn(() => undefined);
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTenantId: (...args) => mockGetTenantId(...args),
}));

const mockGetCloudFrontConfig = jest.fn(() => null);
const mockResolveBuildInfo = jest.fn(() => ({
  commit: null,
  commitShort: null,
  branch: null,
  buildDate: null,
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getCloudFrontConfig: (...args) => mockGetCloudFrontConfig(...args),
  resolveBuildInfo: (...args) => mockResolveBuildInfo(...args),
}));

const request = require('supertest');
const express = require('express');
const { SystemCapabilities, configCapability } = require('@librechat/data-schemas');
const configRoute = require('../config');
const { forgetLiveFace } = require('~/server/services/tenantFace');
const { IDENTITY_ENV } = require('../../../test/identity');

function createApp(user) {
  const app = express();
  app.disable('x-powered-by');
  if (user) {
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
  }
  app.use('/api/config', configRoute);
  return app;
}

const baseAppConfig = {
  registration: { socialLogins: ['google', 'github'] },
  interfaceConfig: {
    privacyPolicy: { externalUrl: 'https://example.com/privacy' },
    termsOfService: { externalUrl: 'https://example.com/tos' },
    modelSelect: true,
  },
  turnstileConfig: { siteKey: 'test-key' },
  modelSpecs: { list: [{ name: 'test-spec' }] },
  webSearch: { searchProvider: 'tavily' },
};

const mockUser = {
  id: 'user123',
  email: 'owner@example.com',
  role: 'USER',
  tenantId: undefined,
};

/** The session of these tests is the installation's owner, who sees every voice, the voice picker and holds every capability. */
beforeEach(() => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'], voicePicker: true },
    roles: [],
  });
});

afterEach(() => {
  delete process.env.TENANT_ACCESS;
  jest.resetAllMocks();
  mockResolveBuildInfo.mockReturnValue({
    commit: null,
    commitShort: null,
    branch: null,
    buildDate: null,
  });
  delete process.env.APP_TITLE;
  delete process.env.CHECK_BALANCE;
  delete process.env.START_BALANCE;
  delete process.env.SANDPACK_BUNDLER_URL;
  delete process.env.SANDPACK_STATIC_BUNDLER_URL;
  delete process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES;
  delete process.env.ALLOW_REGISTRATION;
  delete process.env.ALLOW_SOCIAL_LOGIN;
  delete process.env.ALLOW_PASSWORD_RESET;
  delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
  delete process.env.DOMAIN_SERVER;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.OPENID_CLIENT_ID;
  delete process.env.OPENID_CLIENT_SECRET;
  delete process.env.OPENID_ISSUER;
  delete process.env.OPENID_SESSION_SECRET;
  delete process.env.GITHUB_CLIENT_ID;
  delete process.env.GITHUB_CLIENT_SECRET;
  delete process.env.DISCORD_CLIENT_ID;
  delete process.env.DISCORD_CLIENT_SECRET;
  delete process.env.SAML_ENTRY_POINT;
  delete process.env.SAML_ISSUER;
  delete process.env.SAML_CERT;
  delete process.env.SAML_SESSION_SECRET;
  delete process.env.ALLOW_ACCOUNT_DELETION;
  delete process.env.ALLOW_EMAIL_CHANGE;
  delete process.env.RAG_API_URL;
  delete process.env.ADMIN_PANEL_URL;
  delete process.env.TENANT_MEMORY_URL;
  delete process.env.TENANT_GROUP_MEMORY_URL;
  delete process.env.TENANT_ESCALATION_ENABLED;
  delete process.env.TENANT_BROWSER_PANEL;
  delete process.env.TENANT_MEMORY_API_KEY;
  delete process.env.TENANT_TEXTS;
  delete process.env.TENANT_FACE;
  delete process.env.ENABLE_INSIGHTS;
  delete process.env.ANALYTICS_GTM_ID;
  delete process.env.CUSTOM_FOOTER;
  delete process.env.HELP_AND_FAQ_URL;
  delete process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE;
  delete process.env.LANGFUSE_FANOUT_ENABLED;
  delete process.env.LANGFUSE_FANOUT_COLLECTOR_URL;
  delete process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED;
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_TRACING_ENABLED;
  delete process.env.LANGFUSE_SAMPLE_RATE;
  delete process.env.TENANT_ISOLATION_STRICT;
  delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
});

describe('GET /api/config', () => {
  describe('unauthenticated (no req.user)', () => {
    it('should resolve the __base__ overrides without runtime augmentation when no tenant context', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue(undefined);
      const app = createApp(null);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
      expect(mockGetAppConfig).not.toHaveBeenCalledWith(
        expect.objectContaining({ failClosed: true }),
      );
    });

    it('should serve the pre-login config: __base__ socialLogins and interface, YAML Turnstile', async () => {
      mockGetTenantId.mockReturnValue(undefined);
      mockResolveBuildInfo.mockReturnValue({
        commit: 'abc1234def',
        commitShort: 'abc1234',
        branch: 'main',
        buildDate: '2026-01-01T00:00:00.000Z',
      });
      /** What the merge hands back: `turnstile` is base-only, so it is librechat.yaml's. */
      const preLoginConfig = {
        registration: { socialLogins: ['google', 'openid'] },
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'https://base.example/privacy' },
          theme: 'clickhouse',
          buildInfo: false,
          modelSelect: false,
        },
        turnstileConfig: { siteKey: 'yaml-site-key' },
      };
      mockGetAppConfig.mockResolvedValue(preLoginConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
      expect(response.body.socialLogins).toEqual(['google', 'openid']);
      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://base.example/privacy' },
        buildInfo: false,
        theme: 'clickhouse',
      });
      expect(response.body).not.toHaveProperty('buildInfo');
      expect(response.body.turnstile).toEqual({ siteKey: 'yaml-site-key' });
    });

    it('publishes configured client timeouts before login and omits invalid ones', async () => {
      mockGetTenantId.mockReturnValue(undefined);
      mockGetAppConfig.mockResolvedValue({ config: { clientLimits: { refreshMs: 90000 } } });
      const configured = await request(createApp(null)).get('/api/config');
      expect(configured.body.clientLimits).toEqual({ refreshMs: 90000 });

      mockGetAppConfig.mockResolvedValue({ config: { clientLimits: { refreshMs: -1 } } });
      const invalid = await request(createApp(null)).get('/api/config');
      expect(invalid.body).not.toHaveProperty('clientLimits');
    });

    it('should never serve a signed-out visitor a policy link that would run script', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          privacyPolicy: {
            externalUrl: '\u00a0javascript:alert(document.domain)',
            openNewTab: true,
          },
          termsOfService: { externalUrl: '\u0001data:text/html,<script>alert(1)</script>' },
        },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface).toEqual({
        privacyPolicy: { openNewTab: true },
        termsOfService: {},
      });
    });

    it('should resolve a tenant context in one read without an explicit tenantId', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('tenant-abc');
      const app = createApp(null);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
    });

    it('should map tenant-scoped config fields in unauthenticated response', async () => {
      const tenantConfig = {
        ...baseAppConfig,
        registration: { socialLogins: ['saml'] },
      };
      mockGetAppConfig.mockResolvedValue(tenantConfig);
      mockGetTenantId.mockReturnValue('tenant-abc');
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.socialLogins).toEqual(['saml']);
      expect(response.body.turnstile).toEqual({ siteKey: 'test-key' });
      expect(response.body).not.toHaveProperty('modelSpecs');
    });

    it('should return minimal payload without authenticated-only fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('modelSpecs');
      expect(response.body).not.toHaveProperty('balance');
      expect(response.body).not.toHaveProperty('webSearch');
      expect(response.body).not.toHaveProperty('bundlerURL');
      expect(response.body).not.toHaveProperty('staticBundlerURL');
      expect(response.body).not.toHaveProperty('sharePointFilePickerEnabled');
      expect(response.body).not.toHaveProperty('sharePointBaseUrl');
      expect(response.body).not.toHaveProperty('sharePointPickerGraphScope');
      expect(response.body).not.toHaveProperty('sharePointPickerSharePointScope');
      expect(response.body).not.toHaveProperty('conversationImportMaxFileSize');
      expect(response.body).not.toHaveProperty('insightsEnabled');
      expect(response.body).not.toHaveProperty('pullRequestsEnabled');
      expect(response.body).not.toHaveProperty('pullRequestsBatchVersion');
      expect(response.body).not.toHaveProperty('mcpApps');
    });

    it('should strip authenticated-only informational fields from unauthenticated response (#12688)', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'internal footer text';
      process.env.HELP_AND_FAQ_URL = 'https://internal.example.com/faq';
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('showBirthdayIcon');
      expect(response.body).not.toHaveProperty('helpAndFaqURL');
      expect(response.body).not.toHaveProperty('sharedLinksEnabled');
      expect(response.body).not.toHaveProperty('publicSharedLinksEnabled');
      expect(response.body).not.toHaveProperty('analyticsGtmId');
      expect(response.body).not.toHaveProperty('openidReuseTokens');
      expect(response.body).not.toHaveProperty('allowAccountDeletion');
      expect(response.body).not.toHaveProperty('allowEmailChange');
      expect(response.body).not.toHaveProperty('customFooter');
      expect(response.body).not.toHaveProperty('adminPanelURL');
    });

    it('should not include share-only fields when share context is requested', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'public footer text';
      process.env.HELP_AND_FAQ_URL = 'https://internal.example.com/faq';
      process.env.SANDPACK_BUNDLER_URL = 'https://bundler.test';
      process.env.SANDPACK_STATIC_BUNDLER_URL = 'https://static-bundler.test';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config?context=share');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('analyticsGtmId');
      expect(response.body).not.toHaveProperty('customFooter');
      expect(response.body).not.toHaveProperty('bundlerURL');
      expect(response.body).not.toHaveProperty('staticBundlerURL');
      expect(response.body).not.toHaveProperty('helpAndFaqURL');
      expect(response.body).not.toHaveProperty('allowAccountDeletion');
      expect(response.body).not.toHaveProperty('allowEmailChange');
    });

    it('should include socialLogins and turnstile from base config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.socialLogins).toEqual(['google', 'github']);
      expect(response.body.turnstile).toEqual({ siteKey: 'test-key' });
    });

    it('should include only privacyPolicy and termsOfService from interface config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://example.com/privacy' },
        termsOfService: { externalUrl: 'https://example.com/tos' },
      });
      expect(response.body.interface).not.toHaveProperty('modelSelect');
    });

    it('should not include interface if no privacyPolicy or termsOfService', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { modelSelect: true },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('interface');
    });

    it('should include the deployment theme so the login page paints it', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { modelSelect: true, theme: 'clickhouse' },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({ theme: 'clickhouse' });
    });

    it('keeps passkeys advertised for management when email login is disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const previous = {
        ALLOW_EMAIL_LOGIN: process.env.ALLOW_EMAIL_LOGIN,
        ALLOW_PASSKEY_LOGIN: process.env.ALLOW_PASSKEY_LOGIN,
      };
      process.env.ALLOW_EMAIL_LOGIN = 'false';
      process.env.ALLOW_PASSKEY_LOGIN = 'true';
      try {
        let isolatedRoute;
        jest.isolateModules(() => {
          isolatedRoute = require('../config');
        });
        const app = express();
        app.use('/api/config', isolatedRoute);

        const response = await request(app).get('/api/config');

        expect(response.body.emailLoginEnabled).toBe(false);
        expect(response.body.passkeyLoginEnabled).toBe(true);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }
    });

    it('should include shared env var fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.APP_TITLE = 'Test App';
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.appTitle).toBe('Test App');
      expect(response.body).toHaveProperty('emailLoginEnabled');
      expect(response.body).toHaveProperty('serverDomain');
    });

    it('should expose the effective two-factor enforcement policy', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'true';
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.twoFactorAuthenticationRequired).toBe(true);
    });

    it('should omit CloudFront cookie refresh from unauthenticated response (#12688)', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
        cookieDomain: '.example.com',
        privateKey: 'test-private-key',
        keyPairId: 'K123ABC',
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should say a memory view is available only where a bank and a key are rendered', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      expect((await request(app).get('/api/config')).body.memoryBrowserEnabled).toBe(false);

      process.env.TENANT_MEMORY_URL = 'http://127.0.0.1:8888/v1/default/banks/luca';
      expect((await request(app).get('/api/config')).body.memoryBrowserEnabled).toBe(false);

      process.env.TENANT_MEMORY_API_KEY = 'a-key';
      const response = await request(app).get('/api/config');
      expect(response.body.memoryBrowserEnabled).toBe(true);
      expect(JSON.stringify(response.body)).not.toContain('a-key');
      expect(JSON.stringify(response.body)).not.toContain('banks/luca');
      expect(response.body.memoryGroupEnabled).toBe(false);

      process.env.TENANT_GROUP_MEMORY_URL = 'http://127.0.0.1:8888/v1/default/banks/team';
      const withGroup = await request(app).get('/api/config');
      expect(withGroup.body.memoryGroupEnabled).toBe(true);
      expect(JSON.stringify(withGroup.body)).not.toContain('banks/team');
    });

    it('should say the head shows open questions in cards only where the escalation service is rendered', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      expect((await request(app).get('/api/config')).body.escalationEnabled).toBe(false);

      process.env.TENANT_ESCALATION_ENABLED = 'false';
      expect((await request(app).get('/api/config')).body.escalationEnabled).toBe(false);

      process.env.TENANT_ESCALATION_ENABLED = 'true';
      expect((await request(app).get('/api/config')).body.escalationEnabled).toBe(true);
    });

    it('should say the browser has a live panel only where a live browser service is rendered', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      expect((await request(app).get('/api/config')).body.browserPanelEnabled).toBe(false);

      process.env.TENANT_BROWSER_PANEL = 'false';
      expect((await request(app).get('/api/config')).body.browserPanelEnabled).toBe(false);

      process.env.TENANT_BROWSER_PANEL = 'true';
      const response = await request(app).get('/api/config');
      expect(response.body.browserPanelEnabled).toBe(true);
      expect(JSON.stringify(response.body)).not.toContain('127.0.0.1:8326');
    });

    describe("the root voice's face", () => {
      const face = {
        default: 'it',
        palette: {
          fg: '#1f2328',
          bg: '#eaeef2',
          ring: '#1f2328',
          dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
        },
        words: { done: { it: 'Fatto.', en: 'Done.' } },
      };

      it("should carry the face's palette and words to a signed-in person, and not to a caller who is not", async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        const before = (await request(createApp(null)).get('/api/config')).text;
        process.env.TENANT_FACE = JSON.stringify(face);

        expect((await request(createApp(mockUser)).get('/api/config')).body.face).toEqual(face);
        const anonymous = await request(createApp(null)).get('/api/config');
        expect(anonymous.text).toBe(before);
        expect(anonymous.body).not.toHaveProperty('face');
      });

      it("should carry the drawing style and each voice's look, leaving out only what is malformed", async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.TENANT_FACE = JSON.stringify({
          ...face,
          style: 'ink',
          looks: {
            chat: { character: 'rossella', color: 'plum', glasses: true },
            acme: { character: 'fox', accessory: '<b>', glasses: 'yes' },
            broken: { color: 'plum' },
          },
        });

        const sent = (await request(createApp(mockUser)).get('/api/config')).body.face;
        expect(sent.style).toBe('ink');
        expect(sent.looks).toEqual({
          chat: { character: 'rossella', color: 'plum', glasses: true },
          acme: { character: 'fox' },
        });

        process.env.TENANT_FACE = JSON.stringify({ ...face, style: 7, looks: [] });
        expect((await request(createApp(mockUser)).get('/api/config')).body.face).toEqual(face);
      });

      it('should carry the style and the looks the Settings service holds now, with nothing restarted', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.TENANT_FACE = JSON.stringify({
          ...face,
          style: 'flat',
          looks: { chat: { character: 'bob' } },
        });
        Object.assign(process.env, IDENTITY_ENV);
        mockSettingsConfigured.mockReturnValue(true);
        mockFetchFace.mockResolvedValue({ style: 'ink', looks: { chat: { character: 'nora' } } });
        try {
          const sent = (await request(createApp(mockUser)).get('/api/config')).body.face;
          expect(sent).toEqual({ ...face, style: 'ink', looks: { chat: { character: 'nora' } } });
        } finally {
          mockSettingsConfigured.mockReturnValue(false);
          delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
        }
      });

      it("should dress the main voice as the person chose, and leave everybody else's as it was", async () => {
        mockGetAppConfig.mockResolvedValue({
          ...baseAppConfig,
          modelSpecs: { list: [{ name: 'chat', softDefault: true }, { name: 'acme' }] },
        });
        const looks = { chat: { character: 'bob' }, acme: { character: 'fox' } };
        process.env.TENANT_FACE = JSON.stringify({ ...face, looks });
        const chooser = {
          ...mockUser,
          personalization: { vera: { look: { character: 'nora', color: 'plum' } } },
        };

        const sent = (await request(createApp(chooser)).get('/api/config')).body.face.looks;
        expect(sent).toEqual({
          chat: { character: 'nora', color: 'plum' },
          acme: { character: 'fox' },
        });
        const other = (await request(createApp(mockUser)).get('/api/config')).body.face.looks;
        expect(other).toEqual(looks);
      });

      it("should tell each person the looks of their own voices, never of somebody else's", async () => {
        process.env.TENANT_ACCESS = JSON.stringify({
          owner: 'owner@example.com',
          member: { grants: [], voices: ['*'], connectors: ['*'], voicePicker: true },
          roles: [],
          voiceOwners: { diary: 'ada@example.com', notes: 'bea@example.com' },
        });
        const specs = {
          list: [{ name: 'chat', softDefault: true }, { name: 'diary' }, { name: 'notes' }],
        };
        mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
        const looks = {
          chat: { character: 'bob' },
          diary: { character: 'fox' },
          notes: { character: 'owl' },
        };
        process.env.TENANT_FACE = JSON.stringify({ ...face, looks });
        const ada = { ...mockUser, id: 'ada', email: 'ada@example.com' };
        const bea = { ...mockUser, id: 'bea', email: 'bea@example.com' };
        const sees = async (user) =>
          Object.keys((await request(createApp(user)).get('/api/config')).body.face.looks).sort();
        const expectCut = async () => {
          expect(await sees(ada)).toEqual(['chat', 'diary']);
          expect(await sees(bea)).toEqual(['chat', 'notes']);
          expect(await sees(mockUser)).toEqual(['chat']);
        };

        /* The rendered faces, then the ones the Settings service answers. */
        await expectCut();
        Object.assign(process.env, IDENTITY_ENV);
        mockSettingsConfigured.mockReturnValue(true);
        mockFetchFace.mockResolvedValue({ style: 'ink', looks });
        forgetLiveFace();
        try {
          await expectCut();
          expect(mockFetchFace).toHaveBeenCalled();
        } finally {
          mockSettingsConfigured.mockReturnValue(false);
          delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
          forgetLiveFace();
        }
      });

      it('should say nothing of a face the tenant turned off or wrote badly, so the head draws the mark', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        const before = (await request(createApp(mockUser)).get('/api/config')).text;

        for (const unusable of [
          '',
          '{not json',
          '{"default":"it"}',
          JSON.stringify({ ...face, palette: { ...face.palette, fg: 'red; background: url(x)' } }),
          JSON.stringify({ ...face, words: { dancing: { it: 'Evviva' } } }),
        ]) {
          process.env.TENANT_FACE = unusable;
          const response = await request(createApp(mockUser)).get('/api/config');
          expect(response.text).toBe(before);
          expect(response.body).not.toHaveProperty('face');
        }
      });
    });

    describe('the deployment text in more than one language', () => {
      const texts = {
        default: 'it',
        welcome: { it: 'Ciao', en: 'Hi' },
        footer: { it: 'Vera, assistente', en: 'Vera, assistant' },
        voices: { chat: { label: { it: 'Vera', en: 'Vera, in English' } } },
      };

      it('should carry the texts a deployment gives in several languages', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.CUSTOM_FOOTER = 'Vera, assistente';
        process.env.TENANT_TEXTS = JSON.stringify(texts);

        const response = await request(createApp(mockUser)).get('/api/config');

        expect(response.body.tenantTexts).toEqual(texts);
        expect(response.body.customFooter).toBe('Vera, assistente');
      });

      it('should answer a deployment that gives one language exactly as it always did', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.CUSTOM_FOOTER = 'Vera, assistente';
        const before = (await request(createApp(mockUser)).get('/api/config')).text;

        for (const unusable of [
          '',
          '   ',
          '{not json',
          '[]',
          '{"default":"it"}',
          '{"default":"it","welcome":{"it":3}}',
        ]) {
          process.env.TENANT_TEXTS = unusable;
          const response = await request(createApp(mockUser)).get('/api/config');
          expect(response.text).toBe(before);
          expect(response.body).not.toHaveProperty('tenantTexts');
        }
      });

      it('should not hand the texts to an unauthenticated caller, whose answer has no custom footer either', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        const before = (await request(createApp(null)).get('/api/config')).text;
        process.env.CUSTOM_FOOTER = 'Vera, assistente';
        process.env.TENANT_TEXTS = JSON.stringify(texts);

        const response = await request(createApp(null)).get('/api/config');

        expect(response.text).toBe(before);
        expect(response.body).not.toHaveProperty('tenantTexts');
      });
    });

    it('should not tell an unauthenticated caller whether a memory view exists', async () => {
      process.env.TENANT_MEMORY_URL = 'http://127.0.0.1:8888/v1/default/banks/luca';
      process.env.TENANT_MEMORY_API_KEY = 'a-key';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);

      const response = await request(createApp(null)).get('/api/config');

      expect(response.body).not.toHaveProperty('memoryBrowserEnabled');
    });

    it('should return 500 when getAppConfig throws', async () => {
      mockGetAppConfig.mockRejectedValue(new Error('Config service failure'));
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to load startup config' });
    });

    it('should not expose endpointsDropParamsMap to unauthenticated callers', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'custom-provider', dropParams: ['temperature'] }],
        },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('endpointsDropParamsMap');
    });
  });

  describe('authenticated (req.user exists)', () => {
    it('exposes retrieval availability only after login without exposing the service URL', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);
      delete process.env.RAG_API_URL;

      const disabled = await request(app).get('/api/config');
      expect(disabled.statusCode).toBe(200);
      expect(disabled.body.ragEnabled).toBe(false);

      process.env.RAG_API_URL = 'http://rag.internal:8000';
      const enabled = await request(app).get('/api/config');
      expect(enabled.statusCode).toBe(200);
      expect(enabled.body.ragEnabled).toBe(true);
      expect(JSON.stringify(enabled.body)).not.toContain(process.env.RAG_API_URL);

      const anonymous = await request(createApp()).get('/api/config');
      expect(anonymous.statusCode).toBe(200);
      expect(anonymous.body).not.toHaveProperty('ragEnabled');
    });

    it('drops a policy link that would run script and keeps the rest of the interface', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'https://example.com/privacy' },
          termsOfService: { externalUrl: 'JavaScript:alert(1)', modalAcceptance: true },
          modelSelect: true,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://example.com/privacy' },
        termsOfService: { modalAcceptance: true },
        modelSelect: true,
      });
    });

    it('should call getAppConfig with role, userId, and tenantId', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('fallback-tenant');
      const app = createApp(mockUser);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        userId: 'user123',
        idOnTheSource: undefined,
        tenantId: 'fallback-tenant',
        failClosed: true,
      });
    });

    it('should prefer user tenantId over getTenantId fallback', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('fallback-tenant');
      const app = createApp({ ...mockUser, tenantId: 'user-tenant' });

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        userId: 'user123',
        idOnTheSource: undefined,
        tenantId: 'user-tenant',
        failClosed: true,
      });
    });

    it.each([
      [undefined, { enabled: false, legacyHtmlEnabled: true }],
      [true, { enabled: true, legacyHtmlEnabled: true }],
      [false, { enabled: false, legacyHtmlEnabled: false }],
    ])('publishes the authenticated MCP Apps policy for raw apps=%s', async (apps, expected) => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: apps === undefined ? {} : { apps },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps).toEqual({
        ...expected,
        cspLimits: { maxSourcesPerDirective: 32, maxSerializedLength: 4096 },
        maxPersistedAppBytes: 1048576,
        maxAdmissionRequestsPerMinute: 240,
        maxActiveViews: 3,
        maxActionPreviewChars: 16384,
      });
    });

    it('publishes deployment-owned MCP App sandbox limits', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: {
          url: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
          maxSourcesPerDirective: 64,
          maxSerializedLength: 8192,
          maxAdmissionRequestsPerMinute: 480,
          maxActiveViews: 7,
          maxActionPreviewChars: 32768,
        },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.body.mcpApps).toEqual({
        enabled: true,
        legacyHtmlEnabled: true,
        cspLimits: { maxSourcesPerDirective: 64, maxSerializedLength: 8192 },
        maxPersistedAppBytes: 1048576,
        maxAdmissionRequestsPerMinute: 480,
        maxActiveViews: 7,
        maxActionPreviewChars: 32768,
        sandboxUrl: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
      });
    });

    it('publishes deployment-owned MCP App operation limits over the defaults', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: { operationLimits: { timeoutMs: 45000, maxActive: 4 } },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps.operationLimits).toEqual({
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 45000,
        maxActive: 4,
      });
    });

    it('publishes no operation limits override when the deployment sets none', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: { maxActiveViews: 7 },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps).not.toHaveProperty('operationLimits');
    });

    it('should include modelSpecs, balance, and webSearch', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.CHECK_BALANCE = 'true';
      process.env.START_BALANCE = '10000';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.modelSpecs).toEqual({ list: [{ name: 'test-spec' }] });
      expect(response.body.balance).toEqual({ enabled: true, startBalance: 10000 });
      expect(response.body.webSearch).toEqual({ searchProvider: 'tavily' });
      expect(response.body.codeEnvironmentDecisionVersion).toBe(1);
    });

    it('does not advertise conversation moves unless the effective policy enables them', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.codeEnvironmentMoveVersion).toBeUndefined();
      expect(response.body.codeWorkspaceRecoveryVersion).toBeUndefined();
    });

    it('advertises enabled conversation moves regardless of decision activation', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              conversationMoves: { enabled: true, allowAttachDetach: true },
            },
          },
        },
      });
      process.env.CODE_ENVIRONMENT_DECISION_VERSION = '0';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.codeEnvironmentDecisionVersion).toBeUndefined();
      // An already-open V1 client compares this value against its compiled literal 1.
      expect(response.body.codeEnvironmentMoveVersion).toBe(1);
      /** Attach and detach ride the same policy on their own number. */
      expect(response.body.codeEnvironmentTransitionVersion).toBe(2);
      expect(response.body.codeWorkspaceRecoveryVersion).toBe(1);
    });

    it.each([undefined, '1'])(
      'advertises code environment decisions by default and when set to 1 (%p)',
      async (version) => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        if (version === undefined) {
          delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
        } else {
          process.env.CODE_ENVIRONMENT_DECISION_VERSION = version;
        }
        const app = createApp(mockUser);

        const response = await request(app).get('/api/config');

        expect(response.body.codeEnvironmentDecisionVersion).toBe(1);
      },
    );

    it.each(['0', '2', '1.0', 'true'])(
      'does not advertise unsupported code environment decision version %s',
      async (version) => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.CODE_ENVIRONMENT_DECISION_VERSION = version;
        const app = createApp(mockUser);

        const response = await request(app).get('/api/config');

        expect(response.body.codeEnvironmentDecisionVersion).toBeUndefined();
      },
    );

    it('should strip private prompt fields from model spec presets', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        modelSpecs: {
          enforce: false,
          prioritize: true,
          list: [
            {
              name: 'guarded-spec',
              label: 'Guarded Spec',
              skills: ['private-skill'],
              preset: {
                endpoint: 'openAI',
                model: 'gpt-4o',
                promptPrefix: 'private prompt prefix',
                instructions: 'private assistant instructions',
                additional_instructions: 'private additional instructions',
                system: 'private bedrock system',
                context: 'private context',
                examples: [{ input: { content: 'a' }, output: { content: 'b' } }],
                greeting: 'Hello',
              },
            },
          ],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.modelSpecs.list[0].preset).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        greeting: 'Hello',
      });
      /** Narrowed to the boolean the chat badge seeds from — an absent field is
       *  indistinguishable from `skills: false` — while the names stay server-side. */
      expect(response.body.modelSpecs.list[0].skills).toBe(true);
      expect(JSON.stringify(response.body.modelSpecs.list[0])).not.toContain('private-skill');
    });

    it('should include full interface config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual(baseAppConfig.interfaceConfig);
    });

    it('delivers the configured steer arm confirmation timeout to authenticated clients', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          ...baseAppConfig.interfaceConfig,
          steerArmConfirmationTimeoutMs: 30_000,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface.steerArmConfirmationTimeoutMs).toBe(30_000);
    });

    it('should include authenticated-only env var fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.SANDPACK_BUNDLER_URL = 'https://bundler.test';
      process.env.SANDPACK_STATIC_BUNDLER_URL = 'https://static-bundler.test';
      process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES = '5000000';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.bundlerURL).toBe('https://bundler.test');
      expect(response.body.staticBundlerURL).toBe('https://static-bundler.test');
      expect(response.body.conversationImportMaxFileSize).toBe(5000000);
    });

    it('should advertise Insights only when ENABLE_INSIGHTS is enabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      let response = await request(app).get('/api/config');
      expect(response.body.insightsEnabled).toBe(false);

      process.env.ENABLE_INSIGHTS = 'true';
      response = await request(app).get('/api/config');
      expect(response.body.insightsEnabled).toBe(true);
    });

    describe('pull requests', () => {
      const savedEnv = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
      beforeEach(() => {
        delete process.env.GITHUB_TOKEN;
        delete process.env.GH_TOKEN;
        delete process.env.GITHUB_PULL_REQUEST_TOKEN;
      });
      afterEach(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });

      it.each([
        ['unset', undefined, 'tok', false],
        ['switched off', { enabled: false, allowAllRepositories: true }, 'tok', false],
        ['scoped but without any token', { allowAllRepositories: true }, undefined, false],
        ['a token but no repository scope', { enabled: true }, 'tok', false],
        ['scoped with a token, no enabled switch', { allowAllRepositories: true }, 'tok', true],
        ['listed repositories with a token', { allowedRepositories: ['o/r'] }, 'tok', true],
      ])(
        'should advertise pull requests only when they can work (%s)',
        async (_label, pullRequests, token, expected) => {
          if (token) process.env.GITHUB_TOKEN = token;
          mockGetAppConfig.mockResolvedValue({
            ...baseAppConfig,
            endpoints: { agents: pullRequests ? { pullRequests } : {} },
          });
          const response = await request(createApp(mockUser)).get('/api/config');
          expect(response.body.pullRequestsEnabled).toBe(expected);
          /** The batch route's version rides with the flag, so a client never sees one without the other. */
          if (expected) {
            expect(response.body.pullRequestsBatchVersion).toBe(1);
            expect(response.body.pullRequestsMaxConcurrentLookups).toBe(4);
          } else {
            expect(response.body).not.toHaveProperty('pullRequestsBatchVersion');
            expect(response.body).not.toHaveProperty('pullRequestsMaxConcurrentLookups');
          }
        },
      );

      it('advertises the configured lookup limit so a fallback client can keep to it', async () => {
        process.env.GITHUB_TOKEN = 'tok';
        mockGetAppConfig.mockResolvedValue({
          ...baseAppConfig,
          endpoints: {
            agents: { pullRequests: { allowAllRepositories: true, maxConcurrentLookups: 2 } },
          },
        });
        const response = await request(createApp(mockUser)).get('/api/config');
        expect(response.body.pullRequestsMaxConcurrentLookups).toBe(2);
      });

      it('should not advertise pull requests for a config with no endpoints', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        const response = await request(createApp(mockUser)).get('/api/config');
        expect(response.body.pullRequestsEnabled).toBe(false);
      });
    });

    /** A held-capability set that grants connection access and prompt-sync manage access. */
    const fullLangfuseAccess = () =>
      new Set([
        SystemCapabilities.ACCESS_ADMIN,
        SystemCapabilities.MANAGE_CONFIGS,
        configCapability('langfuse'),
        SystemCapabilities.MANAGE_PROMPTS,
      ]);

    it('should advertise Langfuse fanout only when the toggle and collector URL are configured', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      const app = createApp(mockUser);

      let response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);

      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = '   ';
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);

      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(true);
    });

    it('hides Langfuse connection access when tenant export is emergency-disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = 'true';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it('advertises Langfuse connection access from capabilities rather than the user role', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.TENANT_ISOLATION_STRICT = 'true';
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp({ ...mockUser, role: 'DELEGATED_ADMIN' });

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, configCapability('langfuse')]),
      );
      let response = await request(app).get('/api/config');
      expect(response.body.langfuseConnectionAccess).toBe(true);

      mockGetHeldCapabilities.mockResolvedValue(new Set([SystemCapabilities.ACCESS_ADMIN]));
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('advertises prompt-sync manage access alongside connection access when the admin holds manage:prompts', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(true);
      expect(response.body.langfusePromptManageAccess).toBe(true);
      expect(mockGetHeldCapabilities).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([SystemCapabilities.MANAGE_PROMPTS]),
      );
    });

    it('withholds prompt-sync manage access when the admin lacks manage:prompts', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, SystemCapabilities.MANAGE_CONFIGS]),
      );

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(true);
      expect(response.body.langfusePromptManageAccess).toBe(false);
    });

    it('withholds prompt-sync manage access when Langfuse connection access itself is unavailable, even if manage:prompts is held', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, SystemCapabilities.MANAGE_PROMPTS]),
      );

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(false);
      expect(mockGetHeldCapabilities).toHaveBeenCalledTimes(1);
    });

    it('withholds Langfuse connection access without admin access', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(new Set());
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('advertises Langfuse connection access by default in single-tenant mode', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);
    });

    it('hides single-tenant connection settings when environment credentials are configured', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
      process.env.LANGFUSE_SECRET_KEY = 'sk-env';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it.each([
      ['LANGFUSE_TRACING_ENABLED', 'false'],
      ['LANGFUSE_SAMPLE_RATE', '0'],
    ])('hides Langfuse connection settings when %s=%s', async (key, value) => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env[key] = value;
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it.each([
      ['environment credentials', { LANGFUSE_PUBLIC_KEY: 'pk-env', LANGFUSE_SECRET_KEY: 'sk-env' }],
      ['tracing disabled', { LANGFUSE_TRACING_ENABLED: 'false' }],
      ['zero sampling', { LANGFUSE_SAMPLE_RATE: '0' }],
      ['strict tenants without fanout', { TENANT_ISOLATION_STRICT: 'true' }],
      [
        'tenant export disabled',
        {
          LANGFUSE_FANOUT_ENABLED: 'true',
          LANGFUSE_FANOUT_COLLECTOR_URL: 'http://collector:4318',
          LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED: 'true',
        },
      ],
    ])('advertises prompt access with %s without advertising trace access', async (_mode, env) => {
      Object.assign(process.env, env, { LANGFUSE_PROMPT_SYNC_AVAILABLE: 'true' });
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      const response = await request(createApp(mockUser)).get('/api/config');
      expect(response.status).toBe(200);
      expect(response.body.langfusePromptSyncAccess).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(true);
      expect(mockGetHeldCapabilities).toHaveBeenCalledTimes(1);
    });

    it.each([
      [false, true],
      [true, false],
    ])('requires admin=%s and Langfuse manage=%s for prompt access', async (admin, manage) => {
      process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE = 'true';
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(
        new Set([
          ...(admin ? [SystemCapabilities.ACCESS_ADMIN] : []),
          ...(manage ? [configCapability('langfuse')] : []),
          SystemCapabilities.MANAGE_PROMPTS,
        ]),
      );
      const response = await request(createApp(mockUser)).get('/api/config');
      expect(response.body.langfusePromptSyncAccess).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('shows prompt settings without sync permission when tracing is disabled', async () => {
      process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE = 'true';
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, configCapability('langfuse')]),
      );

      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.body.langfusePromptSyncAccess).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(false);
    });

    it('should include post-login informational fields', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'authenticated footer text';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('helpAndFaqURL');
      expect(response.body).toHaveProperty('sharedLinksEnabled');
      expect(response.body).toHaveProperty('publicSharedLinksEnabled');
      expect(response.body).toHaveProperty('showBirthdayIcon');
      expect(response.body).toHaveProperty('openidReuseTokens');
      expect(response.body.analyticsGtmId).toBe('GTM-XYZ');
      expect(response.body.customFooter).toBe('authenticated footer text');
    });

    it('should advertise CloudFront cookie refresh when signed-cookie mode is active', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
        cookieDomain: '.example.com',
        privateKey: 'test-private-key',
        keyPairId: 'K123ABC',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.cloudFront).toEqual({
        cookieRefresh: {
          endpoint: '/api/auth/cloudfront/refresh',
          domain: 'https://cdn.example.com',
        },
      });
    });

    it('should omit CloudFront cookie refresh when signed-cookie mode is inactive', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'url',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should omit CloudFront cookie refresh when cookie mode cannot mint cookies', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should merge per-user balance override into config', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        balance: {
          enabled: true,
          startBalance: 50000,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.balance).toEqual(
        expect.objectContaining({
          enabled: true,
          startBalance: 50000,
        }),
      );
    });

    it('should set allowAccountDeletion to false for authenticated users without ACCESS_ADMIN', async () => {
      process.env.ALLOW_ACCOUNT_DELETION = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(false);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(false);
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should enable email changes by default for authenticated users', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowEmailChange).toBe(true);
    });

    it('should disable email changes when ALLOW_EMAIL_CHANGE is false', async () => {
      process.env.ALLOW_EMAIL_CHANGE = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowEmailChange).toBe(false);
    });

    it('should override allowAccountDeletion to true for users with ACCESS_ADMIN capability', async () => {
      process.env.ALLOW_ACCOUNT_DELETION = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(true);
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should not call hasCapability when allowAccountDeletion is already true', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(true);
      expect(mockHasCapability).not.toHaveBeenCalled();
    });

    it('should include adminPanelURL for users with ACCESS_ADMIN capability', async () => {
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.adminPanelURL).toBe('https://admin.example.com');
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should omit adminPanelURL for authenticated users without ACCESS_ADMIN', async () => {
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(false);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('adminPanelURL');
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should omit adminPanelURL when ADMIN_PANEL_URL is not set', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('adminPanelURL');
    });

    it('should return 500 when getAppConfig throws', async () => {
      mockGetAppConfig.mockRejectedValue(new Error('Config service failure'));
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(500);
      expect(response.body).toHaveProperty('error');
      expect(mockGetAppConfig).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user123', failClosed: true }),
      );
    });
  });

  describe('endpointsDropParamsMap', () => {
    it('maps dropParams for array-configured custom endpoints', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [
            { name: 'custom-provider', dropParams: ['temperature', 'top_p'] },
            { name: 'no-drop-provider' },
          ],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({
        'custom-provider': ['temperature', 'top_p'],
      });
    });

    it('normalizes an ollama custom endpoint name to lowercase', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'Ollama', dropParams: ['stop'] }],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({ ollama: ['stop'] });
    });

    it('keeps azureOpenAI dropParams model-specific instead of merging across groups', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          azureOpenAI: {
            groupMap: {
              groupA: { dropParams: ['temperature'] },
              groupB: { dropParams: ['temperature', 'top_p'] },
            },
            modelGroupMap: {
              'model-a': { group: 'groupA' },
              'model-b': { group: 'groupB' },
            },
          },
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap.azureOpenAI).toEqual({
        'model-a': ['temperature'],
        'model-b': ['temperature', 'top_p'],
      });
    });

    it('excludes endpoints without dropParams and non-param endpoints like agents', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'no-drop-provider' }],
          azureOpenAI: {
            groupMap: { groupA: {} },
            modelGroupMap: { 'model-a': { group: 'groupA' } },
          },
          agents: [{ name: 'agents-provider', dropParams: ['temperature'] }],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({});
    });

    it('returns an empty map when appConfig has no endpoints', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({});
    });
  });

  describe('buildInfo payload', () => {
    const populatedBuildInfo = {
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      commitShort: 'abcdef1',
      branch: 'dev',
      buildDate: '2026-04-20T12:00:00Z',
    };

    it('includes buildInfo in authenticated response when interface flag is not explicitly disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.buildInfo).toEqual(populatedBuildInfo);
    });

    it('omits buildInfo when interface.buildInfo is false', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('omits buildInfo when all resolver fields are null', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue({
        commit: null,
        commitShort: null,
        branch: null,
        buildDate: null,
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('includes buildInfo in unauthenticated response when flag is not disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.buildInfo).toEqual(populatedBuildInfo);
    });

    it('omits buildInfo in unauthenticated response when interface.buildInfo is false', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('propagates interface.buildInfo=false in unauthenticated response so clients can hide About tab', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toBeDefined();
      expect(response.body.interface.buildInfo).toBe(false);
    });

    it('does not add interface.buildInfo=true to unauthenticated response (default stays implicit)', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { privacyPolicy: { externalUrl: 'https://x' }, buildInfo: true },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toBeDefined();
      expect(response.body.interface).not.toHaveProperty('buildInfo');
    });

    it('includes interface block with only buildInfo=false when nothing else is set', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { buildInfo: false },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({ buildInfo: false });
    });
  });
});

/** TENANT-ONLY: the picker lists the signed-in person's voices and the Settings area reads `can()`. */
describe('GET /api/config for several people', () => {
  const specs = {
    list: [
      { name: 'vera', label: 'Vera', preset: { endpoint: 'agents', agent_id: 'agent_vera' } },
      { name: 'support', preset: { endpoint: 'agents', agent_id: 'agent_support' } },
    ],
  };
  const access = {
    owner: 'owner@example.com',
    ownerUserId: 'u0',
    member: {
      grants: ['settings.read'],
      voices: ['support'],
      connectors: ['*'],
      models: ['claude/haiku'],
    },
    roles: [
      {
        name: 'sales',
        admin: false,
        members: ['sam@example.com'],
        grants: ['settings.read', 'settings.write'],
        voices: ['*'],
        connectors: ['*'],
        models: ['claude/haiku', 'claude/sonnet'],
      },
    ],
    identityServers: {},
    serverOwners: {},
  };
  const person = (email) => ({ id: `id-${email}`, email, role: 'USER' });
  const voicesOf = (body) => body.modelSpecs.list.map((spec) => spec.name);

  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('gives each person their own voices and their own settingsAccess', async () => {
    process.env.TENANT_ACCESS = JSON.stringify(access);
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });

    const sam = (await request(createApp(person('sam@example.com'))).get('/api/config')).body;
    const olga = (await request(createApp(person('olga@example.com'))).get('/api/config')).body;
    const owner = (await request(createApp(person('owner@example.com'))).get('/api/config')).body;

    expect(voicesOf(sam)).toEqual(['vera', 'support']);
    expect(voicesOf(olga)).toEqual(['support']);
    expect(voicesOf(owner)).toEqual(['vera', 'support']);
    expect(sam.settingsAccess).toEqual({
      read: true,
      write: true,
      credentials: false,
      users: false,
      owner: false,
    });
    expect(olga.settingsAccess).toEqual({
      read: true,
      write: false,
      credentials: false,
      users: false,
      owner: false,
    });
    expect(owner.settingsAccess).toEqual({
      read: true,
      write: true,
      credentials: true,
      users: true,
      owner: true,
    });
  });

  it('names the voice of the agents a person may use and of no other', async () => {
    process.env.TENANT_ACCESS = JSON.stringify(access);
    process.env.TENANT_PROJECTS_URL = 'http://127.0.0.1:8335';
    process.env.PROJECTS_API_KEY = 'projects-key';
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({
      agent_vera: 'chat',
      agent_support: 'support',
      agent_private: 'private',
    });
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    const voicesFor = async (user) =>
      (await request(createApp(user)).get('/api/config')).body.projectVoices;
    try {
      expect(await voicesFor(person('olga@example.com'))).toEqual({ agent_support: 'support' });
      /* The first agent is left out by what the render says it is, whatever it is called. */
      process.env.TENANT_VOICE_AGENTS = JSON.stringify({
        agent_vera: 'main',
        agent_support: 'support',
      });
      process.env.TENANT_PROJECTS_VOICE = 'main';
      expect(await voicesFor(person('sam@example.com'))).toEqual({ agent_support: 'support' });
      /* The names are those of the person's own list, and only of an agent they hold. */
      const namesFor = async (email) => {
        const { body } = await request(createApp(person(email))).get('/api/config');
        return [body.firstAgentName, body.projectsAgentName];
      };
      process.env.TENANT_FIRST_VOICE = 'vera';
      process.env.TENANT_PROJECTS_VOICE = 'vera';
      const vera = specs.list.find((spec) => spec.name === 'vera').label;
      expect(await namesFor('sam@example.com')).toEqual([vera, vera]);
      expect(await namesFor('olga@example.com')).toEqual([undefined, undefined]);
    } finally {
      delete process.env.TENANT_FIRST_VOICE;
      delete process.env.TENANT_PROJECTS_VOICE;
      delete process.env.TENANT_PROJECTS_URL;
      delete process.env.PROJECTS_API_KEY;
      delete process.env.TENANT_VOICE_AGENTS;
    }
  });

  it.each([['GUEST', ['artifacts']]])(
    'tells a %s account what a signed-out caller is told and what its own pages draw from, and nothing else',
    async (role, sections) => {
      process.env.TENANT_ACCESS = JSON.stringify({ ...access, adminRole: 'Bosses' });
      process.env.TENANT_PROJECTS_URL = 'http://127.0.0.1:8335';
      process.env.PROJECTS_API_KEY = 'projects-key';
      process.env.TENANT_FACE = JSON.stringify({ default: 'en', looks: {} });
      mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
      try {
        const anonymous = (await request(createApp(null)).get('/api/config')).body;
        /* an address the file lists, so only the role keeps the installation's from them */
        const sent = (
          await request(createApp({ ...person('owner@example.com'), role })).get('/api/config')
        ).body;
        const added = Object.keys(sent).filter((key) => !(key in anonymous));
        const allowed = [
          'analyticsGtmId',
          'customFooter',
          'helpAndFaqURL',
          'allowAccountDeletion',
          'allowEmailChange',
          'maxPasskeysPerUser',
          'openidReuseTokens',
          'sharedLinksEnabled',
          'artifactsEnabled',
          'settingsAccess',
          'sections',
          'cannotConnect',
          'canShareChats',
        ];
        expect(added.filter((key) => !allowed.includes(key))).toEqual([]);
        expect(sent).toMatchObject({ sections, cannotConnect: [], canShareChats: false });
        expect(Object.values(sent.settingsAccess)).not.toContain(true);
      } finally {
        delete process.env.TENANT_PROJECTS_URL;
        delete process.env.PROJECTS_API_KEY;
        delete process.env.TENANT_FACE;
      }
    },
  );

  it('tells a PERSON account of its own app, with nothing of the installation in it', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({ ...access, adminRole: 'Bosses' });
    process.env.TENANT_FACE = JSON.stringify({
      default: 'it',
      looks: { boss: { character: 'nora' } },
    });
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    try {
      /* an address the file lists, so only the role keeps the installation's from them */
      const sent = (
        await request(createApp({ ...person('owner@example.com'), role: 'PERSON' })).get(
          '/api/config',
        )
      ).body;
      expect(sent.modelSpecs.list.map((spec) => [spec.name, spec.preset.agent_id])).toEqual([
        ['vera', 'agent_outsider'],
      ]);
      expect(sent.face.looks).toEqual({ vera: { character: 'bob' } });
      expect(sent).toMatchObject({
        appTitle: 'Vera',
        sections: ['files', 'memory'],
        modelChoices: [],
        sharedLinksEnabled: false,
        cannotConnect: [],
        canShareChats: false,
      });
      expect(Object.values(sent.settingsAccess)).not.toContain(true);
      for (const spec of specs.list.filter((spec) => spec.name !== 'vera')) {
        expect(JSON.stringify(sent)).not.toContain(`"${spec.name}"`);
      }

      const chooser = {
        ...person('owner@example.com'),
        role: 'PERSON',
        personalization: { vera: { look: { character: 'nora', color: 'plum' } } },
      };
      const dressed = (await request(createApp(chooser)).get('/api/config')).body;
      expect(dressed.face.looks).toEqual({ vera: { character: 'nora', color: 'plum' } });
    } finally {
      delete process.env.TENANT_FACE;
    }
  });

  it('tells each person whether their role may share a chat, and how long a link stays open', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...access,
      roles: [
        ...access.roles,
        { name: 'sharers', members: ['ann@example.com'], grants: ['sharing'] },
      ],
    });
    process.env.TENANT_SHARE_EXPIRY_DAYS = '14';
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    const bodyOf = async (email) =>
      (await request(createApp(person(email))).get('/api/config')).body;
    try {
      const ann = await bodyOf('ann@example.com');
      const sam = await bodyOf('sam@example.com');
      const owner = await bodyOf('owner@example.com');

      expect(ann.canShareChats).toBe(true);
      expect(owner.canShareChats).toBe(true);
      expect(sam.canShareChats).toBe(false);
      expect(sam.sharedLinksExpiryDays).toBe(14);
    } finally {
      delete process.env.TENANT_SHARE_EXPIRY_DAYS;
    }
  });

  it('lists a voice with an owner for that person alone, a second administrator included', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...access,
      roles: [
        ...access.roles,
        {
          name: 'root',
          admin: true,
          members: ['boss@example.com'],
          voices: ['*'],
          connectors: ['*'],
        },
      ],
      voiceOwners: { vera: 'sam@example.com' },
    });
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    const listOf = async (email) =>
      voicesOf((await request(createApp(person(email))).get('/api/config')).body);

    expect(await listOf('sam@example.com')).toEqual(['vera', 'support']);
    expect(await listOf('boss@example.com')).toEqual(['support']);
    expect(await listOf('owner@example.com')).toEqual(['support']);
  });

  it("tells the skills picker whether the head adds a person's own skills to every agent's catalog", async () => {
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    const flag = async () =>
      (await request(createApp(person('sam@example.com'))).get('/api/config')).body.personalSkills;

    process.env.TENANT_ACCESS = JSON.stringify(access);
    expect(await flag()).toBe(true);
    delete process.env.TENANT_ACCESS;
    expect(await flag()).toBe(false);
  });

  it('says a person makes agents of their own only with the switch on', async () => {
    process.env.TENANT_ACCESS = JSON.stringify(access);
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    const config = async () =>
      (await request(createApp(person('sam@example.com'))).get('/api/config')).body;

    expect((await config()).ownAgents).toBeUndefined();
    process.env.VERA_OWN_AGENTS = 'true';
    try {
      expect((await config()).ownAgents).toBe(true);
    } finally {
      delete process.env.VERA_OWN_AGENTS;
    }
  });

  it('tells each person whether they see the voice picker, and opens a new chat on their start voice when they do not', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...access,
      member: { ...access.member, voices: ['vera', 'support'] },
      roles: [{ ...access.roles[0], voicePicker: true }],
    });
    mockGetAppConfig.mockResolvedValue({
      ...baseAppConfig,
      modelSpecs: {
        list: [{ ...specs.list[0], softDefault: true }, specs.list[1]],
      },
    });
    const config = async (email) =>
      (await request(createApp(person(email))).get('/api/config')).body;
    const defaults = (body) =>
      body.modelSpecs.list.filter((spec) => spec.default === true).map((spec) => spec.name);

    const sam = await config('sam@example.com');
    const olga = await config('olga@example.com');
    expect([sam.voicePicker, olga.voicePicker]).toEqual([true, false]);
    // the person with the picker on gets the list as before; the one without gets every new chat on the default voice
    expect(voicesOf(sam)).toEqual(['vera', 'support']);
    expect(defaults(sam)).toEqual([]);
    expect(voicesOf(olga)).toEqual(['vera', 'support']);
    expect(defaults(olga)).toEqual(['vera']);
  });

  it("offers each person the Settings service's groups for them, with the names the picker shows", async () => {
    process.env.TENANT_ACCESS = JSON.stringify(access);
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      anthropic: {
        haiku: { providerId: 'claude', providerKind: 'anthropic' },
        sonnet: { providerId: 'claude', providerKind: 'anthropic' },
      },
    });
    const group = (ids) => ({
      id: 'claude',
      providerId: 'claude',
      label: 'Claude',
      kind: 'anthropic',
      models: ids.map((id) => ({
        id,
        label: id === 'haiku' ? 'Haiku' : id,
        ref: `claude/${id}`,
        endpoint: 'anthropic',
      })),
    });
    const answers = {
      'sam@example.com': [group(['haiku', 'sonnet'])],
      'olga@example.com': [group(['haiku'])],
      'down@example.com': null,
    };
    mockFetchPicker.mockImplementation(async (user) => {
      const groups = user.email in answers ? answers[user.email] : [];
      const voices = user.email === 'sam@example.com' ? { vera: 'claude/haiku', gone: 'x/y' } : {};
      return groups == null ? null : { groups, voices };
    });
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });

    const choices = async (email) =>
      (await request(createApp(person(email))).get('/api/config')).body.modelChoices;

    expect((await choices('sam@example.com'))[0].models.map((model) => model.ref)).toEqual([
      'claude/haiku',
      'claude/sonnet',
    ]);
    expect((await choices('olga@example.com'))[0].models.map((model) => model.label)).toEqual([
      'Haiku',
    ]);
    expect(await choices('owner@example.com')).toEqual([]);
    expect(await choices('down@example.com')).toEqual([]);
    expect(
      (await request(createApp(person('sam@example.com'))).get('/api/config')).body,
    ).not.toHaveProperty('allowedModels');
    /** A voice on a plan is named by its agent, from the rendered voices the person's config carries. */
    expect(
      (await request(createApp(person('sam@example.com'))).get('/api/config')).body.voiceModels,
    ).toEqual({ agent_vera: 'claude/haiku' });
    delete process.env.TENANT_MODEL_PROVIDERS;
  });

  it('offers the browser panel only to a person who holds browser.use', async () => {
    process.env.TENANT_ACCESS = JSON.stringify(access);
    process.env.TENANT_BROWSER_PANEL = 'true';
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, modelSpecs: specs });
    try {
      const sam = (await request(createApp(person('sam@example.com'))).get('/api/config')).body;
      const owner = (await request(createApp(person('owner@example.com'))).get('/api/config')).body;
      expect(sam.browserPanelEnabled).toBe(false);
      expect(owner.browserPanelEnabled).toBe(true);
    } finally {
      delete process.env.TENANT_BROWSER_PANEL;
    }
  });
});

describe('passkey enrollment cap', () => {
  it('publishes the cap normalized from YAML only after authentication', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const appConfig = await AppService({ config: { passkeys: { perUserMax: 2 } } });
    mockGetAppConfig.mockResolvedValue(appConfig);

    const authenticated = await request(createApp(mockUser)).get('/api/config');
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.maxPasskeysPerUser).toBe(2);
    expect(mockGetAppConfig).toHaveBeenCalledWith(
      expect.objectContaining({ userId: mockUser.id, role: mockUser.role }),
    );

    const anonymous = await request(createApp()).get('/api/config');
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).not.toHaveProperty('maxPasskeysPerUser');
  });
});

describe('chat list endpoint filter limit', () => {
  it('publishes the base config limits only after authentication', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const baseConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 3, maxEndpointNameLength: 40 } },
    });
    mockGetAppConfig.mockResolvedValue(baseConfig);

    const authenticated = await request(createApp(mockUser)).get('/api/config');
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.conversationListLimits).toEqual({
      maxEndpointFilters: 3,
      maxEndpointNameLength: 40,
    });
    expect(mockGetAppConfig).toHaveBeenCalledWith({ baseOnly: true });

    const anonymous = await request(createApp()).get('/api/config');
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).not.toHaveProperty('conversationListLimits');
  });

  it('publishes the limits the list route enforces, not a principal override', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const baseConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 2 } },
    });
    const mergedConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 9 } },
    });
    mockGetAppConfig.mockImplementation(async (options) =>
      options?.baseOnly === true ? baseConfig : mergedConfig,
    );

    const response = await request(createApp(mockUser)).get('/api/config');
    expect(response.body.conversationListLimits.maxEndpointFilters).toBe(2);
  });

  it('publishes the schema defaults for a deployment that sets none', async () => {
    const { AppService } = require('@librechat/data-schemas');
    mockGetAppConfig.mockResolvedValue(await AppService({ config: {} }));

    const response = await request(createApp(mockUser)).get('/api/config');
    expect(response.body.conversationListLimits).toEqual({
      maxEndpointFilters: 50,
      maxEndpointNameLength: 128,
    });
  });
});

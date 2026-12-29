const express = require('express');
const {
  isEnabled,
  resolveEmailChangeSettings,
  checkEmailConfig,
  isLangfuseSettingsAvailable,
  getLangfuseSettingsAccess,
  isLangfuseFanoutEnabled,
  getBalanceConfig,
  getCloudFrontConfig,
  getAppConfigOptionsFromUser,
  resolveBuildInfo,
  resolveTitleTiming,
  getConversationTitleCapabilities,
  sanitizeModelSpecs,
  excludeHiddenModelSpecs,
  isFileSnapshotEnabled,
  getEndpointsDropParamsMap,
  resolveCodeEnvironmentDecisionVersion,
  isPasskeyEnabled,
  buildPreLoginInterface,
  resolveMaxPasskeysPerUser,
  resolveCodeEnvironmentMoveCapabilities,
  resolveCodeWorkspaceInheritanceCapability,
  resolveCodeEnvironmentTransitionVersion,
  getTenantTexts,
  loadConversationListLimits,
  getClientLimits,
  resolvePullRequestCapabilities,
  resolvePreLoginAppConfig,
  withSafePolicyLinks,
} = require('@librechat/api');
const {
  DEFAULT_MCP_APP_CSP_LIMITS,
  EModelEndpoint,
  defaultSocialLogins,
  resolveMCPAppsPolicy,
} = require('librechat-data-provider');
const { logger, SystemCapabilities, configCapability } = require('@librechat/data-schemas');
const { hasCapability, getHeldCapabilities } = require('~/server/middleware/roles/capabilities');
const { getLdapConfig } = require('~/server/services/Config/ldap');
const { getRumConfig } = require('~/server/services/Config/rum');
const { getAppConfig } = require('~/server/services/Config/app');
const { filterModelSpecs, filterTenantTexts } = require('~/server/services/tenantVoices');
const { withOwnAgents, withOwnLooks } = require('~/server/services/ownAgentDoors');
const {
  settingsAccess,
  sectionsOf,
  cannotConnect,
  permissionFrom,
  canPickVoice,
  can,
  tenantActive,
  canShareChats,
  canSharePublicly,
  isInternalAddress,
  adminRoleName,
  shareExpiryDays,
  isOwnVoice,
} = require('~/server/services/tenantAccess');
const { limitsFromEnv } = require('~/server/services/tenantGuests');
const { outsideConfig } = require('~/server/services/outside/config');
const { pickerOf, modelLabelsOf } = require('~/server/services/tenantModel');
const { scheduleModelsOf } = require('~/server/services/tenantScheduleModel');
const { isMemoryBrowserConfigured } = require('~/server/services/memoryBrowser');
const { isArtifactsConfigured } = require('~/server/services/publishedArtifacts');
const { isWorkspaceFilesConfigured } = require('~/server/services/workspaceFiles');
const { isQuickPromptsEnabled } = require('~/server/services/quickPrompts/config');
const { liveTenantFace, liveIcons } = require('~/server/services/tenantFace');
const { withPersonalLook } = require('~/server/services/tenantVera');
const { isOutsider, isPerson } = require('~/server/services/guestRole');
const { personConfig } = require('~/server/services/personApp');
const { mailResetOn } = require('~/server/middleware/tenantMailReset');

const router = express.Router();

/**
 * Product patch: whether a person may bring their own API key of a model provider here: the Settings service runs and a provider of a kind a
 * key is pasted for is listed (`TENANT_MODEL_PROVIDERS`).
 */
function ownKeysEnabled() {
  if (
    (process.env.TENANT_SETTINGS_URL ?? '') === '' ||
    (process.env.TENANT_SETTINGS_API_KEY ?? '') === ''
  ) {
    return false;
  }
  try {
    const providers = Object.values(JSON.parse(process.env.TENANT_MODEL_PROVIDERS ?? '{}'));
    return providers.some((models) =>
      Object.values(models).some((model) =>
        ['anthropic', 'openai', 'google', 'openai-compatible'].includes(model?.providerKind),
      ),
    );
  } catch {
    return false;
  }
}

/**
 * Product patch: the voice each of `specs`'s agents is (`TENANT_VOICE_AGENTS`), or nothing when it cannot be read. `specs` is the
 * person's own filtered list, so nobody is told of a voice they may not use. A saved agent of the person's own is the voice
 * its spec is named after; a draft takes no project, so it is none. The agent that reaches every project (`TENANT_PROJECTS_VOICE`) is left out.
 */
function projectVoices(specs) {
  let voiceOf;
  try {
    voiceOf = JSON.parse(process.env.TENANT_VOICE_AGENTS || '{}');
  } catch {
    return {};
  }
  return Object.fromEntries(
    (specs ?? [])
      .map((spec) => [
        spec.preset?.agent_id,
        isOwnVoice(spec.name) && spec.showInMenu !== false
          ? spec.name
          : voiceOf[spec.preset?.agent_id],
      ])
      /* The agent that reaches every project has nothing to be bound to. */
      .filter(
        ([agentId, voice]) => agentId && voice && voice !== process.env.TENANT_PROJECTS_VOICE,
      ),
  );
}

/** Product patch: the label, in this person's list, of the voice the render named in `variable`; undefined when they do not hold it. */
const agentName = (specs, variable) =>
  specs?.find((spec) => spec.name === process.env[variable])?.label;

/** Product patch: read the deployment's texts once at boot, so a malformed `TENANT_TEXTS` is
 *  logged at startup and not at the first request. */
getTenantTexts();
const emailLoginEnabled =
  process.env.ALLOW_EMAIL_LOGIN === undefined || isEnabled(process.env.ALLOW_EMAIL_LOGIN);
const passwordResetEnabled = isEnabled(process.env.ALLOW_PASSWORD_RESET);

const sharedLinksEnabled =
  process.env.ALLOW_SHARED_LINKS === undefined || isEnabled(process.env.ALLOW_SHARED_LINKS);

const publicSharedLinksEnabled =
  sharedLinksEnabled && isEnabled(process.env.ALLOW_SHARED_LINKS_PUBLIC);

const sharePointFilePickerEnabled = isEnabled(process.env.ENABLE_SHAREPOINT_FILEPICKER);
const openidReuseTokens = isEnabled(process.env.OPENID_REUSE_TOKENS);

/**
 * Resolve build metadata eagerly at module load so the first `/api/config`
 * request does not pay the cost of `execFileSync('git', ...)` on the hot path.
 * The resolver caches its result after the first call.
 */
resolveBuildInfo();

function isBirthday() {
  const today = new Date();
  return today.getMonth() === 1 && today.getDate() === 11;
}

/**
 * Pre-login fields rendered by the unauthenticated login, registration, password-reset,
 * and email-verification pages. Any field added here is readable by anonymous callers
 * of `GET /api/config`, so keep this set strictly to what those pages need.
 *
 * See client consumers under `client/src/components/Auth/` and `client/src/routes/Layouts/Startup.tsx`.
 */
function buildPreLoginPayload() {
  const isOpenIdEnabled =
    !!process.env.OPENID_CLIENT_ID &&
    (isEnabled(process.env.OPENID_USE_PKCE) || !!process.env.OPENID_CLIENT_SECRET?.trim()) &&
    !!process.env.OPENID_ISSUER &&
    !!process.env.OPENID_SESSION_SECRET;

  const isSamlEnabled =
    !!process.env.SAML_ENTRY_POINT &&
    !!process.env.SAML_ISSUER &&
    !!process.env.SAML_CERT &&
    !!process.env.SAML_SESSION_SECRET;

  const ldap = getLdapConfig();

  /** @type {Partial<TStartupConfig>} */
  const payload = {
    appTitle: process.env.APP_TITLE || 'LibreChat',
    discordLoginEnabled: !!process.env.DISCORD_CLIENT_ID && !!process.env.DISCORD_CLIENT_SECRET,
    facebookLoginEnabled: !!process.env.FACEBOOK_CLIENT_ID && !!process.env.FACEBOOK_CLIENT_SECRET,
    githubLoginEnabled: !!process.env.GITHUB_CLIENT_ID && !!process.env.GITHUB_CLIENT_SECRET,
    googleLoginEnabled: !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET,
    appleLoginEnabled:
      !!process.env.APPLE_CLIENT_ID &&
      !!process.env.APPLE_TEAM_ID &&
      !!process.env.APPLE_KEY_ID &&
      !!process.env.APPLE_PRIVATE_KEY_PATH,
    passkeyLoginEnabled: isPasskeyEnabled(),
    openidLoginEnabled: isOpenIdEnabled,
    openidLabel: process.env.OPENID_BUTTON_LABEL || 'Continue with OpenID',
    openidImageUrl: process.env.OPENID_IMAGE_URL,
    openidAutoRedirect: isEnabled(process.env.OPENID_AUTO_REDIRECT),
    samlLoginEnabled: !isOpenIdEnabled && isSamlEnabled,
    samlLabel: process.env.SAML_BUTTON_LABEL,
    samlImageUrl: process.env.SAML_IMAGE_URL,
    serverDomain: process.env.DOMAIN_SERVER || 'http://localhost:3080',
    emailLoginEnabled,
    registrationEnabled: !ldap?.enabled && isEnabled(process.env.ALLOW_REGISTRATION),
    socialLoginEnabled: isEnabled(process.env.ALLOW_SOCIAL_LOGIN),
    emailEnabled: checkEmailConfig(),
    passwordResetEnabled,
    /** TENANT-ONLY: a password link by mail (`tenantMailReset.js`), offered like upstream's reset. */
    ...(mailResetOn() ? { passwordResetEnabled: true, mailResetEnabled: true } : {}),
    twoFactorAuthenticationRequired: isEnabled(process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION),
  };

  const minPasswordLength = parseInt(process.env.MIN_PASSWORD_LENGTH, 10);
  if (minPasswordLength && !isNaN(minPasswordLength)) {
    payload.minPasswordLength = minPasswordLength;
  }

  if (ldap) {
    payload.ldap = ldap;
  }

  return payload;
}

/**
 * Fields shared by authenticated chat and share-view config. Anonymous share
 * views receive these through `/api/share/:shareId/config` after share access
 * checks, not through the generic startup config endpoint.
 */
function buildPublicSharePayload() {
  /** @type {Partial<TStartupConfig>} */
  const payload = {
    analyticsGtmId: process.env.ANALYTICS_GTM_ID,
  };

  if (typeof process.env.CUSTOM_FOOTER === 'string') {
    payload.customFooter = process.env.CUSTOM_FOOTER;
  }

  return payload;
}

/**
 * Post-login fields appended only when `req.user` is present. These describe the
 * authenticated UX (account-settings links, share-link feature flags, birthday icon,
 * openid token-reuse marker) and are not needed on the pre-login screens, so they
 * are not exposed to unauthenticated callers.
 */
function buildPostLoginPayload(appConfig) {
  /** @type {Partial<TStartupConfig>} */
  const payload = {
    showBirthdayIcon:
      isBirthday() ||
      isEnabled(process.env.SHOW_BIRTHDAY_ICON) ||
      process.env.SHOW_BIRTHDAY_ICON === '',
    helpAndFaqURL: process.env.HELP_AND_FAQ_URL || undefined,
    /** Product patch: the account menu offers the memory view only where one is configured. */
    memoryBrowserEnabled: isMemoryBrowserConfigured(),
    /** TENANT-ONLY: apps outside Vera may be let in (`features.outside`), so the settings offer the page of who is in. */
    outsideEnabled: outsideConfig() !== null,
    /** TENANT-ONLY: what a new program key may end at while the feature is on. */
    ...(outsideConfig() ? { outsideKeys: { withoutEnd: outsideConfig().keysWithoutEnd } } : {}),
    /** Product patch: the tenant also has a group memory, so the memory view offers its second tab. */
    memoryGroupEnabled: isMemoryBrowserConfigured('group'),
    /** Product patch: the box's artifacts directory is mounted, so the head offers the artifacts page. */
    artifactsEnabled: isArtifactsConfigured(),
    /** Product patch: the tenant runs the workspace, so the rail offers the Files page (the person's own folders, one per voice). */
    workspaceFilesEnabled: isWorkspaceFilesConfigured(),
    /** Product patch: the tenant turned quick prompts on, so the new chat screen asks for them and Account settings offers "Clear suggestions". */
    quickPromptsEnabled: isQuickPromptsEnabled(),
    /** Product patch: this deployment has the escalation service behind it, so the head lists and answers the person's
     * open questions (a password request, a gate no run's panel answers) in cards and polls `/api/tenant/asks`. */
    escalationEnabled: process.env.TENANT_ESCALATION_ENABLED === 'true',
    /** TENANT-ONLY. Vera Code is on: its cards are asked for (`routes/tenantCode.js`). */
    codeEnabled: Boolean(process.env.TENANT_CODE_URL && process.env.CODE_SERVICE_KEY),
    /** TENANT-ONLY. Plans are on: the project page and a plan's chat ask for them (`routes/tenantPlans.js`). */
    plansEnabled: Boolean(process.env.TENANT_PLANNING_URL && process.env.PLANNING_API_KEY),
    /** Product patch: this deployment has the live browser service, so the page draws the browser panel (a right-hand
     * column or a sheet) and its header button, and reads `/api/tenant/browser/stream`; off, the per-profile card stays. */
    browserPanelEnabled: process.env.TENANT_BROWSER_PANEL === 'true',
    settingsEnabled:
      (process.env.TENANT_SETTINGS_URL ?? '') !== '' &&
      (process.env.TENANT_SETTINGS_API_KEY ?? '') !== '',
    /** Product patch: the skills service is behind this deployment, so the Settings area has a Skills area for
     * the team's skills (`/api/tenant/team-skills`). */
    teamSkillsEnabled:
      (process.env.TENANT_SKILLS_URL ?? '') !== '' && (process.env.SKILLS_API_KEY ?? '') !== '',
    /** Product patch: the subscription proxy is behind this deployment (`TENANT_SUBSCRIPTION_PROXY_URL`), so the Settings
     * area has an Accounts area where an administrator connects a plan before any provider spends it. */
    subscriptionProxyEnabled: (process.env.TENANT_SUBSCRIPTION_PROXY_URL ?? '') !== '',
    /** Product patch: a person may bring their own API key of a model provider here (the Settings service keeps it). */
    ownKeysEnabled: ownKeysEnabled(),
    /** Product patch: the projects service keeps each project's pages (`TENANT_PROJECTS_URL`): the project page shows them
     * and projects can nest. */
    projectPagesEnabled:
      (process.env.TENANT_PROJECTS_URL ?? '') !== '' && (process.env.PROJECTS_API_KEY ?? '') !== '',
    sharedLinksEnabled,
    publicSharedLinksEnabled,
    openidReuseTokens,
    ragEnabled: Boolean(process.env.RAG_API_URL?.trim()),
    /** Read inline (not module-level) for per-request evaluation and test isolation */
    allowAccountDeletion:
      process.env.ALLOW_ACCOUNT_DELETION === undefined ||
      isEnabled(process.env.ALLOW_ACCOUNT_DELETION),
    allowEmailChange: resolveEmailChangeSettings(appConfig?.emailChange).enabled,
    maxPasskeysPerUser: resolveMaxPasskeysPerUser(appConfig?.passkeys),
  };

  /** Product patch: the text the deployment gives in more than one language. Absent when it
   *  gives one, so the answer of a one-language deployment is the one it always was. */
  const tenantTexts = getTenantTexts();
  if (tenantTexts) {
    payload.tenantTexts = tenantTexts;
  }

  return payload;
}

function buildBuildInfoPayload(interfaceConfig) {
  if (interfaceConfig?.buildInfo === false) {
    return undefined;
  }
  const info = resolveBuildInfo();
  if (!info.commit && !info.branch && !info.buildDate) {
    return undefined;
  }
  return {
    commit: info.commit,
    commitShort: info.commitShort,
    branch: info.branch,
    buildDate: info.buildDate,
  };
}

function buildWebSearchConfig(appConfig) {
  const ws = appConfig?.webSearch;
  if (!ws) {
    return undefined;
  }
  const { searchProvider, scraperProvider, rerankerType } = ws;
  if (!searchProvider && !scraperProvider && !rerankerType) {
    return undefined;
  }
  return {
    ...(searchProvider && { searchProvider }),
    ...(scraperProvider && { scraperProvider }),
    ...(rerankerType && { rerankerType }),
  };
}

function buildCloudFrontStartupConfig() {
  const config = getCloudFrontConfig();
  if (
    config?.imageSigning !== 'cookies' ||
    !config.domain ||
    !config.cookieDomain ||
    !config.privateKey ||
    !config.keyPairId
  ) {
    return undefined;
  }

  return {
    cookieRefresh: {
      endpoint: '/api/auth/cloudfront/refresh',
      domain: config.domain,
    },
  };
}

/** The startup configuration of a caller with no session. */
async function buildAnonymousPayload(preLoginPayload) {
  const baseConfig = await resolvePreLoginAppConfig(getAppConfig);

  /** @type {Partial<TStartupConfig>} */
  const payload = {
    ...preLoginPayload,
    socialLogins: baseConfig?.registration?.socialLogins ?? defaultSocialLogins,
    turnstile: baseConfig?.turnstileConfig,
    rum: getRumConfig(baseConfig?.config?.telemetry),
    clientLimits: getClientLimits(baseConfig?.config?.clientLimits),
  };

  const interfaceConfig = baseConfig?.interfaceConfig;
  const preLoginInterface = buildPreLoginInterface(interfaceConfig);
  if (preLoginInterface) {
    payload.interface = preLoginInterface;
  }

  const buildInfo = buildBuildInfoPayload(interfaceConfig);
  if (buildInfo) {
    payload.buildInfo = buildInfo;
  }
  return payload;
}

/** TENANT-ONLY: the anonymous configuration and the fields the account's own pages draw from, and no other. */
async function buildOutsiderPayload(user, preLoginPayload) {
  const anonymous = await buildAnonymousPayload(preLoginPayload);
  /* A person account has an app of its own to draw; a guest has its page alone. */
  const person = isPerson(user) ? await personConfig(user, anonymous.interface) : {};
  const account = buildPostLoginPayload(await resolvePreLoginAppConfig(getAppConfig));
  return {
    ...anonymous,
    ...buildPublicSharePayload(),
    helpAndFaqURL: account.helpAndFaqURL,
    allowAccountDeletion: account.allowAccountDeletion,
    allowEmailChange: account.allowEmailChange,
    maxPasskeysPerUser: account.maxPasskeysPerUser,
    openidReuseTokens: account.openidReuseTokens,
    sharedLinksEnabled: account.sharedLinksEnabled,
    artifactsEnabled: account.artifactsEnabled,
    settingsAccess: settingsAccess(user),
    /* said empty: a page that reads no list of sections shows every one */
    sections: sectionsOf(user),
    cannotConnect: [],
    canShareChats: false,
    ...person,
  };
}

router.get('/', async function (req, res) {
  try {
    const preLoginPayload = buildPreLoginPayload();
    const publicSharePayload = buildPublicSharePayload();

    if (!req.user) {
      return res.status(200).send(await buildAnonymousPayload(preLoginPayload));
    }

    /**
     * TENANT-ONLY: a guest and a person account are told what a signed-out caller is, and what their own pages need: nothing of the
     * installation's voices, models, role names or faces reaches them.
     */
    if (isOutsider(req.user)) {
      return res.status(200).send(await buildOutsiderPayload(req.user, preLoginPayload));
    }

    const [loadedConfig, conversationListLimits] = await Promise.all([
      getAppConfig({
        ...getAppConfigOptionsFromUser(req.user),
        failClosed: true,
      }),
      loadConversationListLimits(getAppConfig),
    ]);
    /* TENANT: with the person's own agents, on a copy. */
    const appConfig = await withOwnAgents(req, loadedConfig);
    const codeEnvironmentDecisionVersion = resolveCodeEnvironmentDecisionVersion(
      process.env.CODE_ENVIRONMENT_DECISION_VERSION,
    );
    const codeEnvironmentMoveCapabilities = resolveCodeEnvironmentMoveCapabilities(appConfig);
    const codeEnvironmentTransitionVersion = resolveCodeEnvironmentTransitionVersion(appConfig);

    const endpointsDropParamsMap = getEndpointsDropParamsMap(appConfig?.endpoints);

    const balanceConfig = getBalanceConfig(appConfig);
    const cloudFront = buildCloudFrontStartupConfig();
    const langfuseFanoutEnabled = isLangfuseFanoutEnabled();
    const langfuseSettingsAvailable = isLangfuseSettingsAvailable();
    let canManageLangfuse = false;
    // Running a sync also requires the prompt-management capability.
    let langfusePromptManageAccess = false;

    if (langfuseSettingsAvailable) {
      try {
        const userId = req.user.id ?? req.user._id?.toString();
        if (userId) {
          const capabilityUser = {
            id: userId,
            role: req.user.role ?? '',
            tenantId: req.user.tenantId,
            idOnTheSource: req.user.idOnTheSource ?? null,
          };
          const held = await getHeldCapabilities(capabilityUser, [
            SystemCapabilities.ACCESS_ADMIN,
            SystemCapabilities.MANAGE_CONFIGS,
            configCapability('langfuse'),
            SystemCapabilities.MANAGE_PROMPTS,
          ]);
          const hasAdminAccess = held.has(SystemCapabilities.ACCESS_ADMIN);
          canManageLangfuse =
            hasAdminAccess &&
            (held.has(SystemCapabilities.MANAGE_CONFIGS) || held.has(configCapability('langfuse')));
          langfusePromptManageAccess =
            canManageLangfuse && held.has(SystemCapabilities.MANAGE_PROMPTS);
        }
      } catch (err) {
        logger.warn(`[config] Langfuse capability check failed: ${err.message}`);
      }
    }

    /** @type {TStartupConfig} */
    const payload = {
      ...preLoginPayload,
      ...publicSharePayload,
      ...buildPostLoginPayload(appConfig),
      ...getConversationTitleCapabilities(appConfig?.interfaceConfig),
      conversationListLimits,
      sharedLinksSnapshotFilesEnabled: sharedLinksEnabled && isFileSnapshotEnabled(appConfig),
      /* Product patch: how many days a link to a shared chat stays open, said in the share dialog (absent without the tenant layer, where links follow the chat's own retention). */
      ...(sharedLinksEnabled && tenantActive() ? { sharedLinksExpiryDays: shareExpiryDays() } : {}),
      socialLogins: appConfig?.registration?.socialLogins ?? defaultSocialLogins,
      projects: appConfig?.projects,
      interface: withSafePolicyLinks(appConfig?.interfaceConfig),
      titleGenerationTiming: resolveTitleTiming({
        appConfig,
        endpoint: EModelEndpoint.agents,
      }),
      turnstile: appConfig?.turnstileConfig,
      /** TENANT-ONLY: only the voices the signed-in person's role allows, each with the picture its agent has now. */
      modelSpecs: await liveIcons(
        sanitizeModelSpecs(
          excludeHiddenModelSpecs(
            filterModelSpecs(req.user, appConfig?.modelSpecs, getTenantTexts()),
          ),
        ),
      ),
      balance: balanceConfig,
      bundlerURL: process.env.SANDPACK_BUNDLER_URL,
      staticBundlerURL: process.env.SANDPACK_STATIC_BUNDLER_URL,
      sharePointFilePickerEnabled,
      sharePointBaseUrl: process.env.SHAREPOINT_BASE_URL,
      sharePointPickerGraphScope: process.env.SHAREPOINT_PICKER_GRAPH_SCOPE,
      sharePointPickerSharePointScope: process.env.SHAREPOINT_PICKER_SHAREPOINT_SCOPE,
      conversationImportMaxFileSize: process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES
        ? parseInt(process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES, 10)
        : 0,
      langfuseFanoutEnabled,
      ...getLangfuseSettingsAccess(canManageLangfuse),
      langfusePromptManageAccess,
      insightsEnabled: isEnabled(process.env.ENABLE_INSIGHTS),
      /** Lets the client skip the pull request lookup entirely when the feature is off. */
      ...resolvePullRequestCapabilities(appConfig, process.env),
      compactionEnabled: appConfig?.summarization?.enabled !== false,
      ...(codeEnvironmentDecisionVersion != null ? { codeEnvironmentDecisionVersion } : {}),
      mcpApps: resolveMCPAppsPolicy(
        appConfig?.mcpSettings?.apps,
        appConfig?.mcpAppSandbox ?? DEFAULT_MCP_APP_CSP_LIMITS,
        appConfig?.mcpAppSandbox?.maxPersistedAppBytes,
        appConfig?.mcpAppSandbox?.maxAdmissionRequestsPerMinute,
        appConfig?.mcpAppSandbox?.url,
        appConfig?.mcpAppSandbox?.maxActiveViews,
        appConfig?.mcpAppSandbox?.maxActionPreviewChars,
        appConfig?.mcpAppSandbox?.operationLimits,
      ),
      ...codeEnvironmentMoveCapabilities,
      ...resolveCodeWorkspaceInheritanceCapability(process.env.CODE_ENVIRONMENT_DECISION_VERSION),
      ...(codeEnvironmentTransitionVersion != null ? { codeEnvironmentTransitionVersion } : {}),
      ...(cloudFront ? { cloudFront } : {}),
      rum: getRumConfig(appConfig?.config?.telemetry),
      clientLimits: getClientLimits(appConfig?.config?.clientLimits),
      fileUploadSseEnabled: isEnabled(process.env.FILE_UPLOAD_SSE_ENABLED),
      endpointsDropParamsMap: endpointsDropParamsMap,
      /** TENANT-ONLY: what the Settings area may show this person, each boolean from `can()`. */
      settingsAccess: settingsAccess(req.user),
      /**
       * TENANT-ONLY: the sections of the rail this person sees, from their role in the tenant file and never from the
       * client. A route of a section answers 403 to a person without it, whatever this list says.
       */
      sections: sectionsOf(req.user),
      /** TENANT-ONLY: the kinds of their own account this person holds no permission for, and who gives it, so the pages offer no door the server refuses. */
      cannotConnect: cannotConnect(req.user),
      ...(cannotConnect(req.user).length > 0 ? { permissionFrom: permissionFrom() } : {}),
      /**
       * TENANT-ONLY: with the tenant layer a database skill is its author's alone, and the head adds a person's own
       * skills to the catalog of every agent on top of its allowlist (`resolveAgentScopedSkillIds`). The `$` picker reads this to
       * offer them on an agent whose allowlist does not name them; without the layer the head is plain upstream and adds nothing.
       */
      personalSkills: tenantActive(),
      /**
       * TENANT-ONLY: the models this person may pick besides their voice's own, from their role in the tenant file:
       * `['*']` for every model, `[]` for the voice's own only. Read by the model picker; enforced by a later card.
       */
      /**
       * TENANT-ONLY: whether this person sees the voice picker, from their role in the tenant file and never from the client.
       * `false`: the picker and the voice mention are hidden and every new chat opens on the person's start voice (the spec in
       * `modelSpecs` marked `default`); the agents chat route refuses a new chat on another voice whatever this says.
       */
      voicePicker: canPickVoice(req.user),
      /**
       * TENANT-ONLY: the person makes agents of their own (`VERA_OWN_AGENTS`), so the Agents page offers it. Absent otherwise:
       * the page then asks for nothing of theirs.
       */
      ...(process.env.VERA_OWN_AGENTS === 'true' && req.user != null ? { ownAgents: true } : {}),
      /**
       * TENANT-ONLY: `modelChoices`, the providers and models this person may pick for a project or a conversation, with the names the
       * picker shows (the Settings service's groups for them, one per plan account or key they may use), `voiceModels`, the model each
       * voice on a plan, or with a model they chose, answers them with, by agent id, and `chosenVoiceModels`, those of them they chose;
       * empty when nothing is granted or the service cannot be asked.
       */
      ...(await pickerOf(req.user, appConfig)),
      /** TENANT-ONLY: Vera's rounds are on for the installation, so the new chat screen asks what they prepared. */
      initiativeEnabled: await require('~/server/services/initiative').initiativeAvailable(
        req.user,
      ),
      /** TENANT-ONLY: every model's label by endpoint and id, so a voice's own model reads by name, not id, whatever the role lists. */
      modelLabels: modelLabelsOf(),
      scheduleModels: scheduleModelsOf(),
      /** TENANT-ONLY: the time zone a new schedule starts in, when the tenant names one (`locale.timezone`); else the browser's. */
      ...((process.env.TENANT_TIMEZONE ?? '').trim() !== ''
        ? { defaultTimezone: process.env.TENANT_TIMEZONE.trim() }
        : {}),
      /**
       * TENANT-ONLY: the browser panel is this person's only when they hold the capability behind it (`browser.use`): without it the
       * live routes answer 403, so the page would poll a refusal.
       */
      browserPanelEnabled:
        process.env.TENANT_BROWSER_PANEL === 'true' && can(req.user, 'browser.use'),
      /**
       * TENANT-ONLY: whether this person's role holds `sharing`, so the chat menu offers Share only to them even in the window before the role
       * sync has written the head's SHARED_LINKS bits. Every route that makes a link answers 403 without it.
       */
      canShareChats: canShareChats(req.user),
      /**
       * TENANT-ONLY: whether this person may open a chat to anyone with the link, and whether the installation's address is one an
       * outsider cannot reach, which the share dialog says.
       */
      ...(tenantActive() && req.user != null && canSharePublicly(req.user)
        ? {
            sharedLinksPublic: true,
            sharedLinksInternalAddress: isInternalAddress(process.env.DOMAIN_CLIENT),
          }
        : {}),
      /**
       * TENANT-ONLY: whether this person may invite a guest from outside (the `sharing.guests` capability) and the installation's limits, so a share dialog offers
       * it only to them. Every route that makes a guest answers 403 without the capability.
       */
      ...(tenantActive() && req.user != null && can(req.user, 'sharing.guests')
        ? { guestInvites: limitsFromEnv() }
        : {}),
      /** TENANT-ONLY: what the tenant file calls the administrators' role, for the share dialog (`ADMIN` is the head's name for it). */
      ...(tenantActive() && adminRoleName() != null
        ? { sharedLinksAdminRoleName: adminRoleName() }
        : {}),
    };

    /** TENANT-ONLY: the name of the first agent, sent only to a person who holds it, so the head guesses none. */
    payload.firstAgentName = agentName(payload.modelSpecs?.list, 'TENANT_FIRST_VOICE');

    /** TENANT-ONLY: which voice each of this person's agents is, so a project can be bound to one. */
    if (payload.projectPagesEnabled) {
      payload.projectVoices = projectVoices(payload.modelSpecs?.list);
      payload.projectsAgentName = agentName(payload.modelSpecs?.list, 'TENANT_PROJECTS_VOICE');
    }

    /**
     * TENANT-ONLY: the faces (the root voice's palette entry and lines, the looks of this person's voices, the first one
     * wearing what this person chose, their own agents' as their records say), when the tenant has them on.
     */
    const face = await withOwnLooks(
      req,
      withPersonalLook(req.user, await liveTenantFace(req.user), appConfig?.modelSpecs),
    );
    if (face) {
      payload.face = face;
    }

    /** TENANT-ONLY: the translated voice texts of the voices this person may use, naming no voice they may not. */
    if (payload.tenantTexts) {
      payload.tenantTexts = filterTenantTexts(req.user, payload.tenantTexts, appConfig?.modelSpecs);
    }

    const webSearch = buildWebSearchConfig(appConfig);
    if (webSearch) {
      payload.webSearch = webSearch;
    }

    const buildInfo = buildBuildInfoPayload(appConfig?.interfaceConfig);
    if (buildInfo) {
      payload.buildInfo = buildInfo;
    }

    const adminPanelURL = process.env.ADMIN_PANEL_URL;
    if (adminPanelURL || !payload.allowAccountDeletion) {
      try {
        const userId = req.user.id ?? req.user._id?.toString();
        if (userId) {
          const hasAdminAccess = await hasCapability(
            { id: userId, role: req.user.role ?? '', tenantId: req.user.tenantId },
            SystemCapabilities.ACCESS_ADMIN,
          );
          if (hasAdminAccess && adminPanelURL) {
            payload.adminPanelURL = adminPanelURL;
          }
          if (hasAdminAccess && !payload.allowAccountDeletion) {
            payload.allowAccountDeletion = true;
          }
        }
      } catch (err) {
        logger.warn(`[config] ACCESS_ADMIN capability check failed: ${err.message}`);
      }
    }

    return res.status(200).send(payload);
  } catch (err) {
    logger.error('Error in startup config', err);
    return res.status(500).send({ error: 'Failed to load startup config' });
  }
});

module.exports = router;

require('../config/credentials');

const telemetry = require('./telemetry');
const fs = require('fs');
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..') });
const cors = require('cors');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const passport = require('passport');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const mongoSanitize = require('express-mongo-sanitize');
const { logger, runAsSystem, runInTenant, runAsInstallation } = require('@librechat/data-schemas');
const {
  unsentOnExpiry,
  isEnabled,
  issueCsp,
  apiNotFound,
  createMetrics,
  applyCspNonce,
  createCspPolicy,
  shellCacheHeaders,
  escapeHtmlAttribute,
  ErrorController,
  memoryDiagnostics,
  createSecurityHeaders,
  performStartupChecks,
  handleJsonParseError,
  excludeRumBodyParser,
  GenerationJobManager,
  QUERY_DEVTOOLS_HEADER,
  createStreamServices,
  agentStartupIngressMiddleware,
  agentStartupTelemetryMiddleware,
  initializeFileStorage,
  Tokenizer,
  initializeDeploymentSkills,
  startDeploymentSkillsWatch,
  initializeDeploymentPlugins,
  getDeploymentPluginSkills,
  getDeploymentPluginHookCapabilities,
  registerDeploymentPluginHooks,
  hasDeploymentPluginHooks,
  hasDeploymentPluginToolApprovalHooks,
  setPluginHookSource,
  loadToolApprovalHooks,
  readCallProblems,
  maybeInjectQueryDevtoolsBootstrap,
  injectConfiguredFooterBootstrap,
  injectTenantLocaleBootstrap,
  injectColorModeHandoff,
  readBundledThemeBoot,
  createDeploymentThemeShell,
  preAuthTenantMiddleware,
  requestContextMiddleware,
  registerShutdownTask,
  getRemainingShutdownMs,
  registerBackgroundTaskShutdown,
  configureServerTimeouts,
  createReadinessHandler,
  keyvRedisClient,
  ioredisClient,
  cacheConfig,
  setupGracefulShutdown,
  updateInterfacePermissions,
  configureMessageFilterRegexValidator,
  configureFileConfigRegexEngine,
  configureAgentEventRuntime,
  createAgentEventTerminalHandler,
  createScheduleWriteGate,
  startCodeEnvironmentLifecycleReconciler,
  waitForKeyvRedisClient,
  warnOnUnreachableDeliveryPaths,
  createCodeApiUploadRegistry,
  createRequestSanitizer,
  reportEndpointOverrides,
  syncOwnKeyHolders,
} = require('@librechat/api');
const { connectDb, indexSync } = require('~/db');
const {
  getMessages,
  updateMessage,
  updateAccessPermissions,
  sweepOrphanedPreviews,
  getRoleByName,
  seedDatabase,
  initializeFavorites,
  closeFavorites,
  listAllConfigs,
  recordAuditEntry,
} = require('~/models');
const initializeOAuthReconnectManager = require('./services/initializeOAuthReconnectManager');
const { capabilityContextMiddleware } = require('./middleware/roles/capabilities');
const createValidateImageRequest = require('./middleware/validateImageRequest');
const { initializeGitHubSkillSync } = require('./services/Skills/sync');
const { startSkillDeletionSweep } = require('./services/Skills/deletion');
const {
  initializeAgentTriggerService,
  enqueueAgentTrigger,
  isAgentTriggerServiceReady,
} = require('./services/Agents/triggers');
const {
  initializeBackgroundResponses,
  configureBackgroundResponseQueue,
} = require('./services/Responses');
const {
  initializeChannelFeedback,
  stopChannelFeedback,
  initializeChannelCleanup,
  stopChannelCleanup,
} = require('./services/Channels');
const { resumeAgentEventDetachedAction } = require('./services/Agents/detachedActionResume');
const { initializeScheduleEngine, recordExpiredScheduleApproval } = require('./services/Schedules');
const { endBrowserTurn } = require('./services/tenantTurnEnd'); // TENANT-ONLY
const { jwtLogin, ldapLogin, passportLogin } = require('~/strategies');
const { startExpiredFileSweep } = require('./services/Files/process');
const { checkMigrations } = require('./services/start/migration');
const optionalJwtAuth = require('./middleware/optionalJwtAuth');
const initializeMCPs = require('./services/initializeMCPs');
const { configureSubagentTaskRouting } = require('./services/Endpoints/agents/subagentThreadStore');
const configureSocialLogins = require('./socialLogins');
const createSpaFallback = require('./utils/fallback');
const { getAppConfig, rederiveEndpoints, loadCustomConfig } = require('./services/Config');
const staticCache = require('./utils/staticCache');
const noIndex = require('./middleware/noIndex');
const { guestGate } = require('./middleware/guestSession');
const agentEventMethods = require('~/models');

/** Route admin file-config MIME patterns through a linear-time engine (ReDoS-safe) on upload. */
configureFileConfigRegexEngine();

/** Reject messageFilter PII patterns the RE2 runtime engine cannot compile, at config load. */
configureMessageFilterRegexValidator();

const { PORT, HOST, ALLOW_SOCIAL_LOGIN, DISABLE_COMPRESSION, TRUST_PROXY } = process.env ?? {};

// Allow PORT=0 to be used for automatic free port assignment
const port = isNaN(Number(PORT)) ? 3080 : Number(PORT);
const host = HOST || 'localhost';
const trusted_proxy = Number(TRUST_PROXY) || 1; /* trust first proxy by default */

const app = express();
app.locals.codeApiUploadRegistry = createCodeApiUploadRegistry();
let serverReady = false;
/** @type {import('@librechat/api').ScheduleEngineState} */
let scheduleEngineState = 'starting';

const SERVER_NOT_READY_CODE = 'SERVER_NOT_READY';
const CHAT_START_RETRY_AFTER_SECONDS = '1';

const rejectChatStartsUntilReady = (req, res, next) => {
  if (serverReady || req.method !== 'POST' || req.path === '/abort') {
    return next();
  }

  res.set('Retry-After', CHAT_START_RETRY_AFTER_SECONDS);
  return res.status(503).json({
    code: SERVER_NOT_READY_CODE,
    error: 'Server is still starting. Please retry shortly.',
  });
};

const rejectScheduleWritesUntilReady = createScheduleWriteGate({
  getState: () => scheduleEngineState,
  retryAfterSeconds: CHAT_START_RETRY_AFTER_SECONDS,
});

const configureGenerationStreams = () => {
  const streamServices = createStreamServices();
  GenerationJobManager.configure({
    ...streamServices,
    cleanupOnComplete: !isEnabled(process.env.STREAM_KEEP_COMPLETED_JOBS),
  });
  /** TENANT-ONLY: an expired question's messages are saved as not sent. */
  GenerationJobManager.setApprovalExpiredHandler(
    unsentOnExpiry({ getMessages, updateMessage }, recordExpiredScheduleApproval),
  );
  GenerationJobManager.setTurnEndedHandler(endBrowserTurn); // TENANT-ONLY
  GenerationJobManager.setAdmissionGuard(agentEventMethods.isAgentTriggerPrincipalActive);
  GenerationJobManager.setTerminalHostActionHandler(
    createAgentEventTerminalHandler(agentEventMethods, {
      resumeDetachedAction: resumeAgentEventDetachedAction,
    }),
  );
  GenerationJobManager.initialize();
  // Stop active generations and close their SSE streams while the HTTP server drains.
  registerShutdownTask(
    'generation job manager prepare',
    () => GenerationJobManager.prepareForShutdown(),
    {
      phase: 'pre-drain',
      priority: 100,
    },
  );
  /** Spend the shutdown budget that is actually left waiting for detached generations to
   *  record their own provider drains, holding back a reserve for the tasks after this one.
   *  Abandoning an unrecorded drain fences the next generation permanently. */
  const destroyGenerationJobManager = () => {
    const remaining = getRemainingShutdownMs();
    return GenerationJobManager.destroy(
      remaining == null
        ? undefined
        : { settlementBudgetMs: Math.max(0, remaining - SHUTDOWN_TEARDOWN_RESERVE_MS) },
    );
  };
  // Tear down stream resources before shared caches and telemetry exporters shut down.
  registerShutdownTask('generation job manager', destroyGenerationJobManager, { priority: 100 });
};

/** Reserved for the shutdown tasks that run after the generation job manager. */
const SHUTDOWN_TEARDOWN_RESERVE_MS = 10_000;

const startServer = async () => {
  await waitForKeyvRedisClient();
  const { metricsMiddleware, metricsRouter } = createMetrics({
    collectAgentEventActorStorageMetrics: () =>
      runAsSystem(async () => {
        const now = new Date();
        const [receiptMetrics, reconciliationMetrics] = await Promise.all([
          agentEventMethods.getAgentEventActorReceiptStorageMetrics(now),
          agentEventMethods.getAgentEventActorReconciliationStorageMetrics(now),
        ]);
        return {
          ...receiptMetrics,
          pendingReconciliations: reconciliationMetrics.pending,
          oldestPendingAgeSeconds: reconciliationMetrics.oldestPendingAgeSeconds,
        };
      }),
  });
  if (!process.env.METRICS_SECRET) {
    logger.warn('[metrics] METRICS_SECRET is not set - /metrics will return 401 for all requests');
  }

  if (typeof Bun !== 'undefined') {
    axios.defaults.headers.common['Accept-Encoding'] = 'gzip';
  }
  await connectDb();

  logger.info('Connected to MongoDB');
  /** TENANT-ONLY: before anything writes, records without a tenant get the installation's. */
  await require('./services/tenantScope').stampInstallationRecords();
  /** TENANT-ONLY: somebody taken out of every role takes their pending invite link with them (`services/tenantInvites.js`). */
  require('./services/tenantInvites').watchRemovals();
  /** TENANT-ONLY: with the database as the settings source, the current settings are read before anything is served. */
  await require('./services/tenantSettings').start({ db: () => mongoose.connection.db });
  startCodeEnvironmentLifecycleReconciler({ mongoose });
  indexSync().catch((err) => {
    logger.error('[indexSync] Background sync failed:', err);
  });

  app.disable('x-powered-by');
  app.set('trust proxy', trusted_proxy);

  /* Registered ahead of every route so health checks carry the headers too. */
  const securityHeaders = createSecurityHeaders();
  if (securityHeaders) {
    app.use(securityHeaders);
  }

  if (isEnabled(process.env.TRUST_TENANT_HEADER)) {
    logger.warn(
      '[Security] TRUST_TENANT_HEADER is active. Ensure your reverse proxy strips and sets ' +
        'X-Tenant-Id — untrusted clients must not be able to supply it directly.',
    );
  } else if (isEnabled(process.env.TENANT_ISOLATION_STRICT)) {
    logger.warn(
      '[Security] TENANT_ISOLATION_STRICT is active while TRUST_TENANT_HEADER is disabled. ' +
        'Pre-authentication tenant headers will be ignored.',
    );
  }

  /* TENANT-ONLY: `runAsInstallation`, so what is seeded is the installation's tenant's where isolation is strict. */
  await runAsInstallation(seedDatabase);
  /* Recover stuck `status: 'pending'` records from a crash mid-render.
   * `runAsSystem` is required — `File` is tenant-isolated and strict
   * mode rejects unscoped queries. Lazy sweep in the preview endpoint
   * covers anything younger than the boot cutoff. */
  runAsSystem(sweepOrphanedPreviews).catch((err) => {
    logger.error('[sweepOrphanedPreviews] Background sweep failed:', err);
  });
  /** TENANT-ONLY: notes who keeps a model key of their own where the record lacks it. In the background: nothing waits for it. */
  syncOwnKeyHolders().catch((err) => {
    logger.error('[syncOwnKeyHolders] Background sync failed:', err);
  });
  /** TENANT-ONLY: per-person MCP placeholders (signed identity, memory bank), before any MCP server is inspected. */
  require('./services/tenantMcp').registerTenantPlaceholders();
  /** TENANT-ONLY: the pages a project chat carries, where the installation has a projects service. */
  require('./services/projectPages').registerProjectPages();
  /** TENANT-ONLY: a person's own agent is refused, never asked, what its level of a connector does not let run. */
  require('./services/ownAgentLevels').registerOwnAgentRefusal();
  await initializeFavorites(await loadCustomConfig(false, { storageSelection: true }));
  registerShutdownTask('favorites persistence', closeFavorites, { priority: -100 });
  const appConfig = await getAppConfig({ baseOnly: true });
  /** TENANT-ONLY: what this head starts with, which a configuration taken later is compared with. */
  require('./services/tenantConfigReload').remember();
  await configureSubagentTaskRouting(appConfig?.endpoints?.agents?.subagentActivity);
  registerBackgroundTaskShutdown({
    interruptGraceMs: appConfig?.endpoints?.agents?.backgroundTasks?.shutdownInterruptGraceMs,
  });
  configureAgentEventRuntime(appConfig?.endpoints?.agents?.eventDriven);
  warnOnUnreachableDeliveryPaths(appConfig);
  initializeFileStorage(appConfig);
  /** TENANT-ONLY (LOR-1704): loading a token encoding holds the main thread for about a quarter of a second, which the first chat
   * after a start would otherwise wait for. */
  Promise.all([Tokenizer.initEncoding('claude'), Tokenizer.initEncoding('o200k_base')]).catch(
    (err) => logger.error('[Tokenizer] Failed to load the encodings at start:', err),
  );
  const projectRoot = path.resolve(__dirname, '../..');
  // Plugin hooks execute only when the operator opts in via DEPLOYMENT_PLUGIN_HOOKS;
  // without it, declared hook documents load as parsed-but-inert with a warning.
  await initializeDeploymentPlugins({
    projectRoot,
    hookCapabilities: getDeploymentPluginHookCapabilities(),
  });
  // Hand the run seam its plugin-hook source without a packages/api-internal
  // agents -> plugins import (see agents/hooks/source.ts).
  setPluginHookSource({
    hasHooks: hasDeploymentPluginHooks,
    hasToolApprovalHooks: hasDeploymentPluginToolApprovalHooks,
    register: registerDeploymentPluginHooks,
  });
  await initializeDeploymentSkills({
    projectRoot,
    additionalSkills: getDeploymentPluginSkills(),
  });
  startDeploymentSkillsWatch({ projectRoot, additionalSkills: getDeploymentPluginSkills() });
  initializeGitHubSkillSync(appConfig);
  startSkillDeletionSweep(appConfig.skillDeletion);
  startExpiredFileSweep({ appConfig, loadAppConfig: getAppConfig });
  // Register any programmatic tool-approval policy hooks declared in
  // `endpoints.agents.toolApproval.hooks`. Honor the `enabled` kill switch: when tool
  // approval is off we pass no hooks, so a disabled endpoint imports/runs nothing (and any
  // previously loaded batch is unregistered). Hooks are read from the BASE config only —
  // they register once, process-wide; per-user/tenant differences belong inside the hook
  // (via its context), not in per-override module lists.
  const toolApproval = appConfig?.endpoints?.agents?.toolApproval;
  await loadToolApprovalHooks(toolApproval?.enabled ? toolApproval.hooks : undefined, {
    basePath: path.resolve(__dirname, '../..'),
  });
  // A `readCalls` or `askCalls` rule whose pattern this head cannot honour is never met as a read and always met as an ask, so its calls ask every time: say so at start.
  for (const problem of readCallProblems(toolApproval)) {
    logger.error(
      `[toolApproval] a readCalls or askCalls rule cannot be honoured, its calls always ask: ${problem}`,
    );
  }
  /** TENANT-ONLY: as the seed above. */
  await runAsInstallation(async () => {
    await performStartupChecks(appConfig);
    await updateInterfacePermissions({
      appConfig,
      getRoleByName,
      updateAccessPermissions,
      recordAuditEntry,
    });
  });

  /* Route modules build their rate limiters as they load, so they load only after the
   * startup checks have applied `rateLimits` from librechat.yaml. */
  const routes = require('./routes');

  const indexPath = path.join(appConfig.paths.dist, 'index.html');
  let indexHTML = fs.readFileSync(indexPath, 'utf8');

  // In order to provide support to serving the application in a sub-directory
  // We need to update the base href if the DOMAIN_CLIENT is specified and not the root path
  if (process.env.DOMAIN_CLIENT) {
    const clientUrl = new URL(process.env.DOMAIN_CLIENT);
    const baseHref = clientUrl.pathname.endsWith('/')
      ? clientUrl.pathname
      : `${clientUrl.pathname}/`;
    if (baseHref !== '/') {
      logger.info(`Setting base href to ${baseHref}`);
      indexHTML = indexHTML.replace(/base href="\/"/, `base href="${baseHref}"`);
    }
  }

  /* The composer lays out against whether a footer bar sits beneath it, and
     `/api/config` answers that only after it has painted. One shell serves every
     request, before there is a caller whose overrides could be resolved, so the
     answer is the deployment's base configuration; `/api/config` resolves the
     caller's and the client prefers it. */
  indexHTML = injectConfiguredFooterBootstrap(indexHTML, {
    customFooter: process.env.CUSTOM_FOOTER,
    landingFooter: appConfig?.interfaceConfig?.landingFooter,
  });

  /* Product patch: the deployment's own language, between the person's choice and the
     browser's (docs/develop/head/language.md, "The head opens in the tenant's language"). */
  indexHTML = injectTenantLocaleBootstrap(indexHTML, process.env.TENANT_DEFAULT_LOCALE);
  indexHTML = injectColorModeHandoff(indexHTML, appConfig.interfaceConfig?.colorModeFromUrl);
  const indexShell = createDeploymentThemeShell(
    indexHTML,
    appConfig.interfaceConfig?.theme,
    readBundledThemeBoot(appConfig.paths.dist),
  );

  const cspPolicy = createCspPolicy();
  const shellCache = shellCacheHeaders(cspPolicy != null);

  const sendIndexHtml = (req, res) => {
    res.set(shellCache);
    res.vary(QUERY_DEVTOOLS_HEADER);

    const lang =
      req.cookies.lang ||
      process.env.TENANT_DEFAULT_LOCALE?.trim() ||
      req.headers['accept-language']?.split(',')[0] ||
      'en-US';
    const saneLang = escapeHtmlAttribute(lang);
    let updatedIndexHtml = indexShell(req, res).replace(
      /lang="en-US"/g,
      () => `lang="${saneLang}"`,
    );
    updatedIndexHtml = maybeInjectQueryDevtoolsBootstrap(updatedIndexHtml, req);

    /* Nonce last: every injected script above must be stamped too. */
    if (cspPolicy) {
      const csp = issueCsp(cspPolicy);
      res.set(csp.headerName, csp.headerValue);
      updatedIndexHtml = applyCspNonce(updatedIndexHtml, csp.nonce);
    }
    /** TENANT-ONLY: a page that must never be framed (the request screen) adds its own policy beside the installation's. */
    if (res.locals.neverFramed) {
      res.append('Content-Security-Policy', "frame-ancestors 'none'");
      res.set('X-Frame-Options', 'DENY');
    }

    res.type('html');
    res.send(updatedIndexHtml);
  };

  app.get('/health', (_req, res) => res.status(200).send('OK'));
  app.get('/livez', (_req, res) => res.status(200).send('OK'));
  app.get(
    '/readyz',
    createReadinessHandler(() => serverReady, {
      useRedis: cacheConfig.USE_REDIS,
      ioredis: ioredisClient,
      keyv: keyvRedisClient,
    }),
  );

  /* Middleware */
  app.use(requestContextMiddleware);
  app.use('/api/agents/chat', agentStartupIngressMiddleware);
  app.use(metricsMiddleware);
  app.use(noIndex);
  /**
   * TENANT-ONLY: what a person's machine calls with no session: pairing with a ticket, and the relay to the memory gate and
   * the skills service with a machine key. Before the body parsers and the compression: it pipes raw bodies and answers that are event streams (docs/develop/fork.md).
   */
  app.use('/api/machines/remote', require('./routes/machinesRemote'));
  /**
   * TENANT-ONLY: the installer and the client a machine downloads to connect (`/connect.sh`, `/connect/vera.mjs`), no session,
   * from the head's own image, `/app/connect` (docs/develop/head/machines.md, "Machines: the client").
   */
  app.use(require('./routes/connectAssets'));
  /**
   * TENANT-ONLY: the sign-in of apps outside Vera and `/mcp`, with no session of the head (`features.outside`, docs/develop/outside-doors.md).
   * Before the body parsers: the authorization server reads its own bodies.
   */
  app.use(require('./routes/outside'));
  app.use(express.json({ limit: '3mb' }));
  app.use(express.urlencoded({ extended: true, limit: '3mb' }));
  app.use(excludeRumBodyParser(express.json({ limit: '3mb' })));
  app.use(excludeRumBodyParser(express.urlencoded({ extended: true, limit: '3mb' })));
  app.use(handleJsonParseError);

  /**
   * Express 5 Compatibility: Make req.query writable for mongoSanitize
   * In Express 5, req.query is read-only by default, but express-mongo-sanitize needs to modify it
   */
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'query', {
      ...Object.getOwnPropertyDescriptor(req, 'query'),
      value: req.query,
      writable: true,
    });
    next();
  });

  app.use(createRequestSanitizer(mongoSanitize));
  app.use(cors());
  app.use(cookieParser());

  if (!isEnabled(DISABLE_COMPRESSION)) {
    app.use(compression());
  } else {
    console.warn('Response compression has been disabled via DISABLE_COMPRESSION.');
  }

  app.get('/index.html', sendIndexHtml);
  app.use(staticCache(appConfig.paths.dist));
  app.use(staticCache(appConfig.paths.fonts));
  app.use(staticCache(appConfig.paths.assets));

  if (telemetry.enabled) {
    app.use(telemetry.telemetryMiddleware);
  }
  app.use('/api/agents/chat', agentStartupTelemetryMiddleware);

  if (!ALLOW_SOCIAL_LOGIN) {
    console.warn('Social logins are disabled. Set ALLOW_SOCIAL_LOGIN=true to enable them.');
  }

  /* OAUTH */
  app.use(passport.initialize());
  passport.use(jwtLogin());
  passport.use(passportLogin());

  /* LDAP Auth */
  if (process.env.LDAP_URL && process.env.LDAP_USER_SEARCH_BASE) {
    passport.use(ldapLogin);
  }

  if (isEnabled(ALLOW_SOCIAL_LOGIN)) {
    await configureSocialLogins(app, appConfig);
  }

  /* Per-request capability cache — must be registered before any route that calls hasCapability */
  app.use(capabilityContextMiddleware);

  /**
   * TENANT-ONLY: a guest session reaches only what its allowlist names, whatever router a request is for
   * (`middleware/guestSession.js`); every other route answers it 403, so a route an upstream merge adds is refused by default.
   */
  app.use(guestGate);

  /**
   * TENANT-ONLY: the request screen of an app that asks to come in, and its answer (`routes/outsideConsent.js`). Ahead of the
   * sign-in routes below, whose login limiter counts every request that reaches them.
   */
  app.get('/oauth/interaction/:uid', routes.outsideConsent.page, sendIndexHtml);
  app.use('/oauth/interaction', routes.outsideConsent);
  /* TENANT: any other spelling of the request screen's address is nothing, never the app's page without the screen's headers. */
  app.use(routes.outsideConsent.noOtherScreen);

  /* Pre-auth tenant context for unauthenticated routes that need tenant scoping.
   * The reverse proxy / auth gateway sets `X-Tenant-Id` header for multi-tenant deployments. */
  app.use('/oauth', preAuthTenantMiddleware, routes.oauth);
  /* API Endpoints */
  app.use('/api/auth', preAuthTenantMiddleware, routes.auth);
  app.use('/api/insights', routes.insights);
  app.use('/api/approvals', routes.approvals);
  app.use('/api/memory-browser', routes.memoryBrowser);
  app.use('/api/workspace', routes.workspaceFiles);
  app.use('/api/machines', routes.machines);
  app.use('/api/browser-frames', routes.browserFrames);
  app.use('/api/artifacts', routes.publishedArtifacts);
  app.use('/api/artifacts', routes.publishedArtifactAnswers);
  app.use('/api/artifacts', routes.publishedArtifactShare);
  app.use('/api/surfaces', routes.surfaces);
  app.use('/api/admin', routes.adminAuth);
  app.use('/api/admin/config', routes.adminConfig);
  app.use('/api/admin/code-environments', routes.adminCodeEnvironments);
  app.use('/api/code-environments', routes.codeEnvironments);
  app.use('/api/admin/langfuse', routes.adminLangfuse);
  app.use('/api/admin/grants', routes.adminGrants);
  app.use('/api/admin/groups', routes.adminGroups);
  app.use('/api/admin/roles', routes.adminRoles);
  /* TENANT-ONLY */
  app.use('/api/admin/extra-roles', routes.adminExtraRoles);
  app.use('/api/admin/skills', routes.adminSkills);
  app.use('/api/admin/users', routes.adminUsers);
  app.use('/api/admin/audit-log', routes.adminAuditLog);
  app.use('/api/actions', routes.actions);
  app.use('/api/keys', routes.keys);
  app.use('/api/api-keys', routes.apiKeys);
  app.use('/api/user', routes.user);
  app.use('/api/search', routes.search);
  app.use('/api/messages', routes.messages);
  app.use('/api/convos', routes.convos);
  /** TENANT-ONLY: invite and reset links; two of its calls take no session, so it is mounted before the router below. */
  app.use('/api/tenant/config', routes.tenantConfig);
  app.use('/api/tenant/invites', routes.tenantInvites);
  /** TENANT-ONLY: a person's guests from outside the installation: invite one from a share dialog, list and end one's own. */
  app.use('/api/tenant/guests', routes.tenantGuests);
  /** TENANT-ONLY: what the Email page of Settings asks the head, which alone sends mail (its test, the domain's records). */
  app.use('/api/tenant/mail', routes.tenantMail);
  /** TENANT-ONLY: the person's switches for what tools outside Vera may reach. */
  app.use('/api/tenant/outside/functions', routes.outsideFunctions);
  /** TENANT-ONLY: the apps a person let in, and closing them. */
  app.use('/api/tenant/outside/apps', routes.outsideApps);
  /** TENANT-ONLY: the guide's pages and pictures; the pictures take no session, so it is mounted before the router below. */
  app.use('/api/tenant/guide', routes.tenantGuide);
  /** TENANT-ONLY: the out-of-band message channel for this deployment. */
  app.use('/api/tenant', routes.tenant);
  /** TENANT-ONLY: the live browser panel's stream, pictures and handoff (404 unless TENANT_BROWSER_PANEL). */
  app.use('/api/tenant/browser', routes.tenantBrowser);
  /** TENANT-ONLY: the question cards' reads and answers: a password request, a gate no run's panel answers. */
  app.use('/api/tenant/asks', routes.tenantAsks);
  // Before `tenantCode`, which asks a session of every request: Linear's callback holds none.
  app.use('/api/tenant/code', routes.tenantCodeSetup);
  app.use('/api/tenant/code', routes.tenantCode);
  /** TENANT-ONLY: the person's take-over of a Chrome profile's screen, ticket and done (its WebSocket is attached below). */
  app.use('/api/tenant/screen', routes.tenantScreen);
  /** TENANT-ONLY: the Settings area's proxy to the host's Settings service. */
  app.use('/api/tenant/settings', routes.tenantSettings);
  /** TENANT-ONLY: the PostgreSQL wizard's check of a connection through the database server, before the connector is saved. */
  app.use('/api/tenant/connectors/postgres', routes.tenantPostgresTest);
  /** TENANT-ONLY: the connector wizards' Check step, a connector's state, tools and one free read as the person. */
  app.use('/api/tenant/connectors', routes.tenantConnectorCheck);
  /** TENANT-ONLY: the Settings area's Skills area, a proxy to the skills service's team-skills API. */
  app.use('/api/tenant/team-skills', routes.tenantTeamSkills);
  /** TENANT-ONLY: the pages of a project, a proxy to the projects service. */
  app.use('/api/tenant/project-pages', routes.tenantProjectPages);
  /** TENANT-ONLY: the plans of a project and of a chat, a proxy to the planning service. */
  app.use('/api/tenant/plans', routes.tenantPlans);
  /** TENANT-ONLY: the open work of the tracker projects a project links, read with the person's own connector. */
  app.use('/api/tenant/project-work', routes.tenantProjectWork);
  /** TENANT-ONLY: GitHub sign-in and the repositories a project links, a proxy to the Settings service (404 unless TENANT_SETTINGS_URL). */
  app.use('/api/tenant/github', routes.tenantGithub);
  /** TENANT-ONLY: the Skills page's reads and writes in the signed-in person's library besides the skills: rules, notes, proposals, history, undo, audience. */
  app.use('/api/tenant/library', routes.tenantLibrary);
  /** TENANT-ONLY: what was spent and on what, from the spend ledger. */
  app.use('/api/tenant/usage', routes.tenantUsage);
  /** TENANT-ONLY: whose a memory archive is, for the memory gate, with its key and no session. */
  app.use('/api/tenant/memory-payer', routes.tenantMemoryPayer);
  /** TENANT-ONLY: the person's own Claude and ChatGPT plan accounts, a proxy to the Settings service's accounts API (404 unless TENANT_SETTINGS_URL). */
  app.use('/api/tenant/accounts', routes.tenantAccounts);
  /** TENANT-ONLY: a person's quick prompts and their "Clear suggestions". */
  app.use('/api/tenant/quick-prompts', routes.tenantQuickPrompts);
  app.use('/api/tenant/initiative', routes.tenantInitiative);
  app.use('/api/tenant/teams', routes.tenantTeams);
  /** TENANT-ONLY: a person's own version of the first agent. */
  app.use('/api/tenant/vera', routes.tenantVera);
  /** TENANT-ONLY: the agents a person makes for themselves (404 unless VERA_OWN_AGENTS). */
  app.use('/api/tenant/agents', routes.tenantAgents);
  /** TENANT-ONLY: the screens a new account walks before its first chat. */
  app.use('/api/tenant/first-minutes', routes.tenantFirstMinutes);
  /** TENANT-ONLY: what the Settings People view needs from the head: profiles (`settings.read`) and memory counts (`users.manage`). */
  app.use('/api/tenant/people', routes.tenantPeople);
  /** TENANT-ONLY: every person's machines, for the administrators (`users.manage`); `/api/machines` is the person's own. */
  app.use('/api/tenant/machines', routes.tenantMachines);
  app.use('/api/pull-requests', preAuthTenantMiddleware, routes.pullRequests);
  app.use('/api/traces', routes.traces);
  app.use('/api/presets', routes.presets);
  app.use('/api/projects', routes.projects);
  app.use('/api/prompts', routes.prompts);
  app.use('/api/skills', routes.skills);
  app.use('/api/categories', routes.categories);
  app.use('/api/endpoints', routes.endpoints);
  app.use('/api/balance', routes.balance);
  app.use('/api/models', routes.models);
  app.use('/api/config', preAuthTenantMiddleware, optionalJwtAuth, routes.config);
  app.use('/api/assistants', routes.assistants);
  app.use('/api/files', await routes.files.initialize());
  app.use(
    '/images/',
    createValidateImageRequest({
      secureImageLinks: appConfig.secureImageLinks,
    }),
    routes.staticRoute,
  );
  app.use('/api/share', preAuthTenantMiddleware, routes.share);
  app.use('/api/roles', routes.roles);
  app.use('/api/agents/chat', rejectChatStartsUntilReady);
  app.use('/api/agents', routes.agents);
  app.use('/api/channels', routes.channels);
  app.use('/api/banner', routes.banner);
  app.use('/api/memories', routes.memories);
  app.use('/api/schedules', rejectScheduleWritesUntilReady, routes.schedules);
  app.use('/api/permissions', routes.accessPermissions);

  app.use('/api/tags', routes.tags);
  app.use('/api/mcp', routes.mcp);
  app.use('/api/rum', routes.rum);

  app.use('/metrics', metricsRouter);

  app.use('/api', routes.openapi);

  /** 404 for unmatched API routes */
  app.use('/api', apiNotFound);

  /** SPA fallback - serve index.html for all unmatched routes */
  app.use(createSpaFallback(sendIndexHtml));

  /** Record trace errors before the final error controller. */
  if (telemetry.enabled) {
    app.use(telemetry.telemetryErrorMiddleware);
  }
  /** Error handler (must be last - Express identifies error middleware by its 4-arg signature) */
  app.use(ErrorController);

  configureGenerationStreams();

  configureBackgroundResponseQueue({
    enqueue: enqueueAgentTrigger,
    isReady: isAgentTriggerServiceReady,
  });
  const server = app.listen(port, host, async (err) => {
    if (err) {
      logger.error('Failed to start server:', err);
      process.exit(1);
    }

    /** TENANT-ONLY: the pid file and SIGUSR2 an update's drain uses to end the subscription streams (`services/tenantStreams.js`). */
    require('./services/tenantStreams').armDrainSignal();

    if (host === '0.0.0.0') {
      logger.info(
        `Server listening on all interfaces at port ${port}. Use http://localhost:${port} to access it`,
      );
    } else {
      logger.info(`Server listening at http://${host == '0.0.0.0' ? 'localhost' : host}:${port}`);
    }

    /**
     * The listen callback is async, so any rejection from these awaits would
     * otherwise be detached from `startServer().catch(...)` (which only
     * catches errors that happen before `app.listen`). Without explicit
     * handling, the global `unhandledRejection` handler would swallow init
     * failures and leave the server listening but only partially
     * initialized — passing liveness checks while serving broken requests.
     */
    try {
      await runAsSystem(async () => {
        await initializeMCPs();
        await initializeOAuthReconnectManager();
      });
      /** Logs only, so readiness never waits on reading every config document. */
      reportEndpointOverrides({
        listConfigs: () => runAsSystem(() => listAllConfigs()),
        baseYaml: appConfig?.config ?? {},
        rederiveEndpoints,
      }).catch((err) => {
        logger.error('[config] Failed to report endpoint overrides:', err);
      });
      await checkMigrations();

      const inspectFlags = process.execArgv.some((arg) => arg.startsWith('--inspect'));
      if (inspectFlags || isEnabled(process.env.MEM_DIAG)) {
        memoryDiagnostics.start();
      }
      initializeBackgroundResponses(server.address());
      await initializeAgentTriggerService({
        address: server.address(),
        completionResultBatchSize:
          appConfig?.endpoints?.agents?.backgroundTasks?.completionResultBatchSize,
        completionReceiptBatching:
          appConfig?.endpoints?.agents?.backgroundTasks?.completionReceiptBatching,
        deadLetterRetentionDays: appConfig?.endpoints?.agents?.eventDriven?.deadLetterRetentionDays,
        idlePolling: appConfig?.endpoints?.agents?.eventDriven?.idlePolling,
      });
      const scheduleEngineArmed = (await initializeScheduleEngine()) != null;
      await initializeChannelFeedback();
      registerShutdownTask('channel feedback export', stopChannelFeedback, { priority: 100 });
      registerShutdownTask('channel authority cleanup', stopChannelCleanup, { priority: 100 });
      await initializeChannelCleanup();
      scheduleEngineState = scheduleEngineArmed ? 'armed' : 'unavailable';
      if (!scheduleEngineArmed) {
        // Terminal, not transient: arming is attempted once, so schedule writes are refused
        // for the life of this process. Logged at error level because the only other signal
        // an operator gets is a 503 on every write — every other health signal stays green.
        logger.error(
          '[schedules] write routes are PERMANENTLY unavailable in this process: the engine did not arm. ' +
            'Resolve the cause logged above and restart.',
        );
      }
      /* TENANT-ONLY: the timed jobs are armed inside the installation's tenant, which their timers keep: each applies this
         installation's settings, so it works on its tenant's records and on no other's. */
      await runInTenant(undefined, async () => {
        /** TENANT-ONLY: arms the quick prompts job where the tenant turned the feature on; never stops the head. */
        require('./services/quickPrompts').startQuickPromptsJob();
        /** TENANT-ONLY: arms the check for something new, which starts Vera's rounds; never stops the head. */
        require('./services/initiative/start').startInitiativeCheck();
        /** TENANT-ONLY: ends the guests whose days ran out (sessions, grants), once a minute; a request or a sign-in is refused from the first moment either way. */
        require('./services/tenantGuests').startGuestSweep();
        /** TENANT-ONLY: takes up the erasures a restart or a failure left unfinished, every half minute (`services/tenantErasure.js`). */
        require('./services/tenantErasure').startErasureRunner();
        /** TENANT-ONLY: prepares the exports people asked for and removes the expired ones (`services/tenantExport.js`). */
        require('./services/tenantExport').startExportRunner();
        /** TENANT-ONLY: records the end of an app's access whose day has passed, where apps may be let in. */
        require('./services/outside/access').startOutsideSweep();
        /** TENANT-ONLY: ends machine keys nobody uses, and tells their person a week before (`services/machines.js`). */
        require('./services/machines').startKeySweep();
        /** TENANT-ONLY: with one builder, the agents made with the old one become people's agents; with the switch off again,
         * everything moves back (`services/ownAgentImport.js`). In the background: nothing waits for it, and it never stops
         * the head. */
        void require('./services/ownAgentImport').startAgentImport();
      });
      serverReady = true;
      logger.info('Server readiness checks passing.');
    } catch (initErr) {
      serverReady = false;
      logger.error('Post-listen initialization failed:', initErr);
      process.exit(1);
    }
  });

  configureServerTimeouts(server);
  routes.tenantScreen.attachUpgrade(server);
  require('./routes/machinesRemote').attachBrowserUpgrade(server);
  logger.info('HTTP server timeout configuration', {
    keepAliveTimeout: server.keepAliveTimeout,
    keepAliveTimeoutBuffer: server.keepAliveTimeoutBuffer,
    headersTimeout: server.headersTimeout,
    requestTimeout: server.requestTimeout,
  });

  setupGracefulShutdown(server);
};

/**
 * Boot rejections (e.g. `connectDb`, `getAppConfig`, `performStartupChecks`)
 * must remain fail-fast: a half-initialized process with no listening HTTP
 * server should die immediately so the orchestrator restarts it, instead of
 * being kept alive by the `unhandledRejection` handler below until the
 * liveness probe eventually times out. Mirrors the pattern in
 * `experimental.js`.
 */
startServer().catch(async (err) => {
  await closeFavorites().catch(() => undefined);
  logger.error('Failed to start server:', err);
  process.exit(1);
});

let messageCount = 0;
process.on('uncaughtException', (err) => {
  if (!err.message.includes('fetch failed')) {
    logger.error('There was an uncaught error:', err);
  }

  if (err.message && err.message?.toLowerCase()?.includes('abort')) {
    logger.warn('There was an uncatchable abort error.');
    return;
  }

  if (err.message.includes('GoogleGenerativeAI')) {
    logger.warn(
      '\n\n`GoogleGenerativeAI` errors cannot be caught due to an upstream issue, see: https://github.com/google-gemini/generative-ai-js/issues/303',
    );
    return;
  }

  if (err.message.includes('fetch failed')) {
    if (messageCount === 0) {
      logger.warn('Meilisearch error, search will be disabled');
      messageCount++;
    }

    return;
  }

  if (err.message.includes('OpenAIError') || err.message.includes('ChatCompletionMessage')) {
    logger.error(
      '\n\nAn Uncaught `OpenAIError` error may be due to your reverse-proxy setup or stream configuration, or a bug in the `openai` node package.',
    );
    return;
  }

  if (err.stack && err.stack.includes('@librechat/agents')) {
    logger.error(
      '\n\nAn error occurred in the agents system. The error has been logged and the app will continue running.',
      {
        message: err.message,
        stack: err.stack,
      },
    );
    return;
  }

  if (isEnabled(process.env.CONTINUE_ON_UNCAUGHT_EXCEPTION)) {
    logger.error('Unhandled error encountered. The app will continue running.', {
      name: err?.name,
      message: err?.message,
      stack: err?.stack,
    });
    return;
  }

  process.exit(1);
});

/**
 * Unhandled promise rejection handler.
 *
 * Node 15+ terminates the process by default when a promise rejection is
 * unhandled. MCP OAuth reconnect storms and streamable-HTTP transport resets
 * can produce transient fire-and-forget rejections (ECONNRESET, token refresh
 * races) that are recoverable — the server should log and keep serving other
 * requests rather than silently crash under load.
 *
 * Non-Error reasons are forwarded as-is so structured payloads (e.g.
 * `{ code: "ECONNRESET", errno: -104 }`) survive instead of being collapsed to
 * "[object Object]" by `String()`.
 */
process.on('unhandledRejection', (reason) => {
  if (reason instanceof Error) {
    logger.error('Unhandled promise rejection. The app will continue running.', {
      name: reason.name,
      message: reason.message,
      stack: reason.stack,
      cause: reason.cause,
    });
    return;
  }
  logger.error('Unhandled promise rejection. The app will continue running.', { reason });
});

/** Export app for easier testing purposes */
module.exports = app;

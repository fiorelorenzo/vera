const accessPermissions = require('./accessPermissions');
const assistants = require('./assistants');
const categories = require('./categories');
const adminAuth = require('./admin/auth');
const adminConfig = require('./admin/config');
const adminCodeEnvironments = require('./admin/code');
const codeEnvironments = require('./code-environments');
const adminLangfuse = require('./admin/langfuse');
const adminGrants = require('./admin/grants');
const adminGroups = require('./admin/groups');
const adminRoles = require('./admin/roles');
/* TENANT-ONLY */
const adminExtraRoles = require('./admin/extraRoles');
const adminSkills = require('./admin/skills');
const adminUsers = require('./admin/users');
const adminAuditLog = require('./admin/audit');
const endpoints = require('./endpoints');
const staticRoute = require('./static');
const messages = require('./messages');
const memories = require('./memories');
const presets = require('./presets');
const projects = require('./projects');
const prompts = require('./prompts');
const schedules = require('./schedules');
const skills = require('./skills');
const balance = require('./balance');
const actions = require('./actions');
const apiKeys = require('./apiKeys');
const banner = require('./banner');
const openapi = require('./openapi');
const search = require('./search');
const models = require('./models');
const convos = require('./convos');
const pullRequests = require('./pullRequests');
const traces = require('./traces');
const config = require('./config');
const agents = require('./agents');
const channels = require('./channels');
const roles = require('./roles');
const oauth = require('./oauth');
const files = require('./files');
const share = require('./share');
const tags = require('./tags');
const auth = require('./auth');
const keys = require('./keys');
const user = require('./user');
const mcp = require('./mcp');
const rum = require('./rum');
const insights = require('./insights');
const approvals = require('./approvals');
const memoryBrowser = require('./memoryBrowser');
const workspaceFiles = require('./workspaceFiles');
/** TENANT-ONLY (see routes/machines.js). Must never reach a pr/* branch. */
const machines = require('./machines');
const browserFrames = require('./browserFrames');
const publishedArtifacts = require('./publishedArtifacts');
const surfaces = require('./surfaces');
const publishedArtifactAnswers = require('./publishedArtifactAnswers');
const publishedArtifactShare = require('./publishedArtifactShare');
/** TENANT-ONLY (see routes/tenant.js). Must never reach a pr/* branch. */
const tenant = require('./tenant');
/** TENANT-ONLY (see routes/tenantBrowser.js). Must never reach a pr/* branch. */
const tenantBrowser = require('./tenantBrowser');
/** TENANT-ONLY (see routes/tenantAsks.js). Must never reach a pr/* branch. */
const tenantAsks = require('./tenantAsks');
const tenantCode = require('./tenantCode');
const tenantCodeSetup = require('./tenantCodeSetup');
/** TENANT-ONLY (see routes/tenantScreen.js). Must never reach a pr/* branch. */
const tenantScreen = require('./tenantScreen');
/** TENANT-ONLY (see routes/tenantSettings.js). Must never reach a pr/* branch. */
const tenantSettings = require('./tenantSettings');
/** TENANT-ONLY (see routes/tenantConfig.js). Must never reach a pr/* branch. */
const tenantConfig = require('./tenantConfig');
/** TENANT-ONLY (see routes/tenantConnectorCheck.js). Must never reach a pr/* branch. */
const tenantConnectorCheck = require('./tenantConnectorCheck');
/** TENANT-ONLY (see routes/tenantPostgresTest.js). Must never reach a pr/* branch. */
const tenantPostgresTest = require('./tenantPostgresTest');
/** TENANT-ONLY (see routes/tenantTeamSkills.js). Must never reach a pr/* branch. */
const tenantTeamSkills = require('./tenantTeamSkills');
/** TENANT-ONLY (see routes/tenantGuide.js). Must never reach a pr/* branch. */
const tenantGuide = require('./tenantGuide');
/** TENANT-ONLY (see routes/tenantProjectPages.js). Must never reach a pr/* branch. */
const tenantProjectPages = require('./tenantProjectPages');
/** TENANT-ONLY (see routes/tenantPlans.js). Must never reach a pr/* branch. */
const tenantPlans = require('./tenantPlans');
/** TENANT-ONLY (see routes/tenantProjectWork.js). Must never reach a pr/* branch. */
const tenantProjectWork = require('./tenantProjectWork');
/** TENANT-ONLY (see routes/tenantGithub.js). Must never reach a pr/* branch. */
const tenantGithub = require('./tenantGithub');
/** TENANT-ONLY (see routes/tenantLibrary.js). Must never reach a pr/* branch. */
const tenantLibrary = require('./tenantLibrary');
/** TENANT-ONLY (see routes/tenantUsage.js). Must never reach a pr/* branch. */
const tenantUsage = require('./tenantUsage');
/** TENANT-ONLY (see routes/tenantMemoryPayer.js). Must never reach a pr/* branch. */
const tenantMemoryPayer = require('./tenantMemoryPayer');
/** TENANT-ONLY (see routes/tenantAccounts.js). Must never reach a pr/* branch. */
const tenantAccounts = require('./tenantAccounts');
/** TENANT-ONLY (see routes/tenantQuickPrompts.js). Must never reach a pr/* branch. */
const tenantQuickPrompts = require('./tenantQuickPrompts');
/** TENANT-ONLY (see routes/tenantInitiative.js). Must never reach a pr/* branch. */
const tenantInitiative = require('./tenantInitiative');
/** TENANT-ONLY (see routes/tenantTeams.js). Must never reach a pr/* branch. */
const tenantTeams = require('./tenantTeams');
/** TENANT-ONLY (see routes/tenantVera.js). Must never reach a pr/* branch. */
const tenantVera = require('./tenantVera');
/** TENANT-ONLY (see routes/tenantAgents.js). Must never reach a pr/* branch. */
const tenantAgents = require('./tenantAgents');
/** TENANT-ONLY (see routes/tenantFirstMinutes.js). Must never reach a pr/* branch. */
const tenantFirstMinutes = require('./tenantFirstMinutes');
/** TENANT-ONLY (see routes/tenantInvites.js). Must never reach a pr/* branch. */
const tenantInvites = require('./tenantInvites');
/** TENANT-ONLY (see routes/tenantGuests.js). Must never reach a pr/* branch. */
const tenantGuests = require('./tenantGuests');
/** TENANT-ONLY (see routes/tenantMail.js). Must never reach a pr/* branch. */
const tenantMail = require('./tenantMail');
/** TENANT-ONLY (see routes/tenantPeople.js). Must never reach a pr/* branch. */
const tenantPeople = require('./tenantPeople');
/** TENANT-ONLY (see routes/tenantMachines.js). Must never reach a pr/* branch. */
const tenantMachines = require('./tenantMachines');
/** TENANT-ONLY (see routes/outsideConsent.js). Must never reach a pr/* branch. */
const outsideConsent = require('./outsideConsent');
/** TENANT-ONLY (see routes/outsideFunctions.js). Must never reach a pr/* branch. */
const outsideFunctions = require('./outsideFunctions');
/** TENANT-ONLY (see routes/outsideApps.js). Must never reach a pr/* branch. */
const outsideApps = require('./outsideApps');

module.exports = {
  pullRequests,
  insights,
  approvals,
  memoryBrowser,
  workspaceFiles,
  machines,
  browserFrames,
  publishedArtifacts,
  surfaces,
  publishedArtifactAnswers,
  publishedArtifactShare,
  tenant,
  tenantBrowser,
  tenantAsks,
  tenantCode,
  tenantCodeSetup,
  tenantScreen,
  tenantSettings,
  tenantConfig,
  tenantConnectorCheck,
  tenantPostgresTest,
  tenantTeamSkills,
  tenantGuide,
  tenantProjectPages,
  tenantPlans,
  tenantProjectWork,
  tenantGithub,
  tenantLibrary,
  tenantUsage,
  tenantMemoryPayer,
  tenantAccounts,
  tenantQuickPrompts,
  tenantInitiative,
  tenantTeams,
  tenantVera,
  tenantAgents,
  tenantFirstMinutes,
  tenantInvites,
  tenantGuests,
  tenantMail,
  tenantPeople,
  tenantMachines,
  outsideConsent,
  outsideFunctions,
  outsideApps,
  rum,
  mcp,
  auth,
  adminAuth,
  adminConfig,
  adminCodeEnvironments,
  codeEnvironments,
  adminLangfuse,
  adminGrants,
  adminGroups,
  adminRoles,
  adminExtraRoles,
  adminSkills,
  adminUsers,
  adminAuditLog,
  keys,
  apiKeys,
  user,
  tags,
  roles,
  oauth,
  files,
  share,
  banner,
  openapi,
  agents,
  channels,
  convos,
  traces,
  search,
  config,
  models,
  prompts,
  projects,
  schedules,
  skills,
  actions,
  presets,
  balance,
  messages,
  memories,
  endpoints,
  assistants,
  categories,
  staticRoute,
  accessPermissions,
};

#!/usr/bin/env node
// Vera Code's service (docs/develop/servers/code.md): the one holder of the trackers' tokens, the claims and the queue of delegated cards.
// Usage: node server.mjs [--port 8329]
//
// State is files under `VERA_STATE_DIR` (default `~/.local/state/vera/code`), which the installation's backup carries.
import { homedir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { DEFAULT_CODE_PORT, isCodeService, loadTenant } from "../../tenant/tenant.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { can, normalizeEmail } from "../../tenant/capabilities.mjs";
import { adoptUnowned, cardsUnowned } from "../../erasure/unowned.mjs";
import { userIdOfEmail } from "../../tenant/scope.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { leaveNotice } from "../escalation/notices.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { JIRA_NOTICES } from "./jira.mjs";
import { artifactExists } from "./artifacts.mjs";
import { createGitHub } from "./github.mjs";
import { createGitHubApp } from "./github-app.mjs";
import { createGitHubIssues } from "./github-issues.mjs";
import { serveCode } from "./http.mjs";
import { createJira } from "./jira.mjs";
import { readCodeKey } from "./key.mjs";
import { appOf, credentialReader } from "./linear-app.mjs";
import { codeMcp } from "./mcp.mjs";
import { createCodeService } from "./service.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { administersFrom, createSetup } from "./setup.mjs";
import { overview } from "./status.mjs";

const TICK_MS = 2000;

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? DEFAULT_CODE_PORT : argv[portArg + 1]);
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "code");
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
if (!process.env.VERA_TENANT_DIR) throw new Error("code: VERA_TENANT_DIR is not set");
const tenant = loadTenant(process.env.VERA_TENANT_DIR);
const questions = createGateBroker();
const words = notificationsIn(tenant.locale.default);
// The cards an earlier release wrote with no person are the owner's from here (`../../erasure/unowned.mjs`): a card names its person by address.
adoptUnowned({ tenant, log: (line) => log({ level: "info", msg: line }), as: (served) => normalizeEmail(served.access.owner), passes: [["delegated cards", (address) => cardsUnowned(join(stateDir, "board.json"), address)]] });
/** Leaves a notification for the escalation service to push (`escalation/notices.mjs`), for the person `userId`; with none known nobody is told. */
const leave = ({ from, text }, userId) => {
  if (userId) leaveNotice(questions.dir(), { userId, title: from, text });
  else log({ level: "warn", msg: "a notice was dropped: the installation knows no user id of its person" });
};
/** The owner's own user id: who is told what is the installation's to hear. */
const ownerUserId = () => userIdOfEmail(tenant, tenant.access.owner);
/** A Jira card is a client's to read: what goes wrong is said to the owner alone. */
const jiraOf = ({ id, site, app, delegators }) =>
  createJira({
    site,
    token: credentialReader(tenant, app.token),
    projects: tenant.code.projects.filter((project) => project.installation === id),
    delegators: delegators.map(({ accountId }) => accountId),
    // What a client reads is in the card's language (`language.mjs`), never the installation's.
    words: (language) => chatStrings(language ?? "en").code.jira.status,
    tellOwner: (tell, subject) => leave(words.codeNotice({ kind: JIRA_NOTICES[tell], subject }), ownerUserId()),
  });
// Vera's app of each Linear installation: the tracker adapter and the connecting from Settings use the same one, so its token is renewed once.
const linearApps = new Map(tenant.code.installations.filter((each) => each.tracker === "linear").map((each) => [each.id, appOf(tenant, each, stateDir)]));
const trackerOf = (installation) =>
  installation.tracker === "jira" ? jiraOf(installation) : installation.tracker === "github"
    ? createGitHubIssues({ delegators: installation.delegators.map(({ login }) => login), app: createGitHubApp({ appId: installation.app.appId, privateKey: credentialReader(tenant, installation.app.privateKey) }) })
    : linearApps.get(installation.id).tracker;
const trackers = new Map(tenant.code.installations.map((installation) => [installation.id, trackerOf(installation)]));
const webhookSecrets = new Map(tenant.code.installations.filter(({ app }) => app.webhookSecret).map(({ id, app }) => [id, credentialReader(tenant, app.webhookSecret)]));
const githubs = new Map(tenant.code.projects.map(({ id, credential }) => [id, createGitHub({ token: credentialReader(tenant, credential) })]));
// What runs work GitHub with: never one of the credentials above.
const { githubApp } = tenant.code;
const app = githubApp ? createGitHubApp({ appId: githubApp.appId, privateKey: credentialReader(tenant, githubApp.privateKey) }) : null;
const service = createCodeService({
  stateDir,
  appUrl: (path) => `https://${tenant.domain}${path}`,
  owner: tenant.access.owner,
  installations: tenant.code.installations,
  trackers,
  projects: tenant.code.projects,
  limits: tenant.code.limits,
  github: (project) => githubs.get(project.id),
  app,
  agent: tenant.code.agent,
  // The tenant's own image, else the release's (`compose.env`).
  images: { plain: tenant.code.image ?? process.env.VERA_RUNNER_IMAGE, chrome: tenant.code.imageChrome ?? process.env.VERA_RUNNER_CHROME_IMAGE },
  architectures: tenant.code.imageArchitectures,
  questions,
  // To the devices of the person it is for. A person the installation knows no user of is told nothing: never the owner in their place.
  userIdOf: (email) => userIdOfEmail(tenant, email),
  mayPublish: (email) => can(tenant, email, "users.manage"),
  notify: (notice, person, userId) => {
    const owners = !person || normalizeEmail(person) === normalizeEmail(tenant.access.owner);
    leave(notice, userId ?? (owners ? ownerUserId() : null));
  },
  zone: tenant.locale.timezone,
  strings: chatStrings(tenant.locale.default).code,
  words,
  artifactExists: artifactExists(artifactsDirFor(tenant)),
  webhookSecret: (id) => webhookSecrets.get(id)(),
  log,
});
let ticking = false;
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await service.tick();
  } catch (error) {
    log({ level: "error", msg: "tick failed", error: error.message });
  } finally {
    ticking = false;
  }
}, TICK_MS).unref();

// The chat's `code_status`: only where the tenant lists the server, which gives it its bearer.
const access = serviceAccess({ aud: "code" });
const mcp = tenant.servers.some(isCodeService)
  ? codeMcp({
      token: credentialReader(tenant, "CODE_API_KEY"),
      strings: chatStrings(tenant.locale.default).code.surface,
      find: service.find,
      ticket: service.ticket,
      authorize: access.authorize,
      overview: ({ email, project }) => overview({ trackerDown: chatStrings(tenant.locale.default).code.surface.trackerDown, board: service.store.state, status: service.status(), email, project, now: Date.now() }),
    })
  : undefined;

const currentTenant = () => {
  try {
    return loadTenant(process.env.VERA_TENANT_DIR);
  } catch {
    return null;
  }
};
const erase = createErasureRoute({ tenant: currentTenant, tenantId: tenant.id, log, erase: async (person) => service.erase(person), remaining: (person) => service.eraseRemaining(person), cancel: (person) => service.eraseOver(person), done: (person) => service.eraseOver(person), exporters: service.exporters });

const administers = administersFrom(() => loadTenant(process.env.VERA_TENANT_DIR), can);
const setup = createSetup({ domain: tenant.domain, linear: linearApps, administers, app, projects: tenant.code.projects, tokenOf: ({ credential }) => credentialReader(tenant, credential)(), log });

const server = serveCode({ erase, setup, mcp, port, status: service.status, runs: service.runs, runners: service.runners, head: service.head, webhook: service.intake, key: () => readCodeKey(join(clientsDir(), tenant.id)), onListening: (addr) => log({ level: "info", msg: "code service listening", host: addr.address, port: addr.port }) });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}

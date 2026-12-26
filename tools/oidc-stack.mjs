// The throwaway stack the company sign-in proof (`tools/oidc-proof.mjs`) runs against: the head booted from the base image the CI `boot` job already requires, with
// company sign-in (`auth.kind: oidc`) rendered the way the installation renders it, and a provider double (`tools/oidc/idp-double.mjs`) standing where a company's
// identity provider would. Nothing here touches the live deployment: a fresh `~/.cache/tmp` run directory, a compose project named for the run, every container
// name prefixed with it, and two loopback ports of the run's own (the head's and the provider's).
//
// What is reused from `tools/ci-boot.mjs` rather than copied: the tenant materialisation, the compose substitutions that make a bridge boot possible, the
// health wait. What differs from that job, each on purpose, because this stack is about the tenant's own sign-in:
//   - the env is the honest render. `patchEnv` keeps the tenant's `ALLOW_EMAIL_LOGIN` (false: no password form) and the template's
//     `ALLOW_EMAIL_LOGIN_OVERRIDE` stands, which is what lets only the sync account use the password route; the boot job turns email login on to avoid the provider;
//   - the secrets are the honest render too (`renderSecrets` over credential files, `OPENID_SESSION_SECRET` made by `ensureOidcSessionSecret`, as `veractl render`
//     does), so a render that stopped writing the session secret leaves the head without OpenID, and the proof fails on its first sign-in;
//   - the provider is a sidecar that shares the head's network namespace and serves https on a port that compose publishes to the host's loopback, so the same
//     address, `https://127.0.0.1:<port>/realms/proof`, is the issuer for the head (which refuses a plain http issuer: the OpenID client library does) and for the
//     proof's own client. The double's certificate is made for the run and given to the head as the one extra authority it trusts (`NODE_EXTRA_CA_CERTS`).
//
// Teardown is in `stop()`, and also on SIGINT and SIGTERM.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OIDC_SESSION_SECRET_REF, loadTenant } from "../src/tenant/tenant.mjs";
import { renderLibrechat } from "../src/render/render-librechat.mjs";
import {
  DEFAULT_TEMPLATE_PATH,
  ensureOidcSessionSecret,
  ensureSettingsKey,
  renderEnv,
  renderSecrets,
  resolveCredentialPath,
} from "../src/render/render-env.mjs";
import { composeEnvContent } from "../src/cli/lib/render.mjs";
import { composeProfileLines } from "../src/install/render-compose.mjs";
import { serviceValues } from "../src/install/service-spec.mjs";
import { defaultBaseImage } from "../deploy/fork/base-image.mjs";
import { ensureIdentityKeys } from "../src/secrets/identity-key.mjs";
import { configHome } from "../src/tenant/install.mjs";
import {
  BOOTED_SERVICES,
  BootFailure,
  REPO_ROOT,
  REVISION_LABEL,
  assertBaseMatchesSource,
  assertOverlayApplied,
  assertPortIsFree,
  composeOverlayYaml,
  composeWhere,
  findFreePort,
  log,
  materializeTenantDir,
  patchEnv,
  patchLibrechatYaml,
  prepareBindMounts,
  readForkSourceTree,
  removeRunDir,
  renderTemplateWithoutLine,
  sh,
  waitForHealth,
  writeStandInCredentialFiles,
} from "./ci-boot.mjs";

export const OIDC_DIR = join(REPO_ROOT, "tools", "oidc");
export const OIDC_TENANT_ID = "oidcproof";
// Beside ci-boot's 3091/3092 and the deterministic tier's 3093, on its own loopback port so they can run side by side.
export const OIDC_API_PORT = 3094;
export const CLIENT_ID = "vera-proof-client";
const HEALTH_TIMEOUT_MS = 180_000;
// What the head's own config calls the two things the proof breaks (`--break`).
export const BREAKS = Object.freeze({
  "session-secret": "the render stops writing OPENID_SESSION_SECRET",
  "password-override": "the render stops writing ALLOW_EMAIL_LOGIN_OVERRIDE",
});

/** The compose file layered after ci-boot's overlay: the provider double as a sidecar of `api` (same namespace, so the head reaches it on loopback), its port published on the
 * host's loopback for the proof's client, and the double's certificate made the head's one extra authority. The double is run by the base image's own node. */
export function idpOverlayYaml({ project, image, idpPort, tlsDir, configDir }) {
  return `# Written by tools/oidc-stack.mjs for one run of the company sign-in proof.
services:
  api:
    ports:
      - "127.0.0.1:${idpPort}:${idpPort}"
    environment:
      - NODE_EXTRA_CA_CERTS=/oidc-tls/cert.pem
    volumes:
      - ${tlsDir}:/oidc-tls:ro
  idp:
    image: ${image}
    container_name: ${project}-idp
    network_mode: "service:api"
    user: "1000:1000"
    init: true
    working_dir: /oidc
    entrypoint: ["node", "/oidc/serve.mjs", "--config", "/oidc-config/config.json", "--tls", "/oidc-tls"]
    command: []
    restart: "no"
    mem_limit: 256m
    volumes:
      - ${OIDC_DIR}:/oidc:ro
      - ${configDir}:/oidc-config:ro
      - ${tlsDir}:/oidc-tls:ro
`;
}

/** What `assertOverlayApplied` cannot see: the sidecar shares `api`'s namespace and publishes nothing itself, the provider's port is published on the host's loopback only, and the
 * head trusts the double's authority. A compose merge can silently stop doing any of them. */
export function assertIdpWiring(resolved, { idpPort }) {
  const idp = resolved.services?.idp;
  if (!idp) throw new BootFailure("the resolved project has no idp service");
  if (idp.network_mode !== "service:api") throw new BootFailure(`idp network_mode is ${JSON.stringify(idp.network_mode)}, expected service:api`);
  if ((idp.ports ?? []).length) throw new BootFailure(`idp publishes ports (${JSON.stringify(idp.ports)}): only api publishes, on the host's loopback`);
  const published = (resolved.services?.api?.ports ?? []).filter((port) => Number(port.target) === idpPort);
  if (published.length !== 1 || published[0].host_ip !== "127.0.0.1") {
    throw new BootFailure(`api must publish the provider's port ${idpPort} on 127.0.0.1 only, got ${JSON.stringify(published)}`);
  }
  const env = resolved.services?.api?.environment ?? {};
  if (env.NODE_EXTRA_CA_CERTS !== "/oidc-tls/cert.pem") throw new BootFailure("api does not trust the provider double's certificate (NODE_EXTRA_CA_CERTS)");
}

/** A certificate for `127.0.0.1` that is its own authority, made with the box's openssl: the head refuses an http issuer and a self-signed one it was not told to trust. */
export function makeProviderCertificate(dir) {
  mkdirSync(dir, { recursive: true });
  const made = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
    { encoding: "utf8" },
  );
  if (made.error || made.status !== 0) throw new BootFailure(`openssl could not make the provider double's certificate: ${made.error?.message ?? made.stderr}`);
  // The sidecar runs as uid 1000, which is not always this process's uid; the files are throwaway.
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "key.pem"), 0o644);
  chmodSync(join(dir, "cert.pem"), 0o644);
}

/** The fixture's tenant file, for this run: the provider's address as its issuer. */
function writeRunFixture(path, issuer) {
  const fixture = parseYaml(readFileSync(join(OIDC_DIR, "tenant.oidc.yaml"), "utf8"));
  fixture.auth.issuer = issuer;
  writeFileSync(path, stringifyYaml(fixture));
}

/**
 * Boots the throwaway stack and hands back what the proof needs. The caller MUST call `stop()` (a `finally`): it removes the project, its volumes and the run directory.
 * `breakWhat` is one of `BREAKS`' keys: the render is damaged the way the card names, so the proof must fail.
 *
 * Returns `{ origin, project, issuer, ca, tenant, container, credentialDir, stop }`: `ca` is the double's certificate (the proof's own client trusts it), `container` the head's
 * container name (`docker exec`, the way `veractl auth` reaches the head), `credentialDir` where the sync account's login is kept.
 */
export async function startOidcStack({ base = defaultBaseImage(), apiPort = OIDC_API_PORT, breakWhat, keep = false } = {}) {
  if (breakWhat !== undefined && !(breakWhat in BREAKS)) throw new BootFailure(`--break accepts ${Object.keys(BREAKS).join(" or ")}, got "${breakWhat}"`);
  assertPortIsFree(apiPort);
  const probe = sh("docker", ["image", "inspect", "-f", "{{.Id}}", base], { capture: true, allowFail: true });
  if (probe.status !== 0) throw new BootFailure(`base image ${base} is not in this daemon: build it with node deploy/fork/base-image.mjs or pass --base`);
  const revision = sh("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${REVISION_LABEL}"}}`, base], { capture: true }).stdout.trim();
  assertBaseMatchesSource({ base, revision, source: readForkSourceTree() });

  const idpPort = await findFreePort();
  assertPortIsFree(idpPort);
  const runId = randomUUID().slice(0, 8);
  const project = `vera-oidc-${runId}`;
  const runDir = join(homedir(), ".cache", "tmp", `vera-oidc-${runId}`);
  const stateDir = join(runDir, "state");
  const dataDir = join(runDir, "data");
  const tlsDir = join(runDir, "tls");
  const configDir = join(runDir, "idp");
  const origin = `http://127.0.0.1:${apiPort}`;
  const issuer = `https://127.0.0.1:${idpPort}/realms/proof`;
  const mongoUri = "mongodb://mongodb:27017/LibreChat";
  const meiliUrl = "http://meilisearch:7700";
  const composeArgs = [
    "compose", "-p", project, "--project-directory", stateDir,
    "-f", join(REPO_ROOT, "deploy", "compose", "compose.yml"),
    "-f", join(runDir, "compose.ci.yml"),
    "-f", join(runDir, "compose.idp.yml"),
    "--env-file", join(stateDir, "compose.env"),
  ];
  let started = false;

  // Idempotent, and also run on SIGINT/SIGTERM: a cancelled or timed-out job would otherwise kill node before the caller's `finally`.
  let stopped = false;
  const onSignal = (signal) => {
    stop();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (started) sh("docker", [...composeArgs, "down", "-v", "--remove-orphans", "--timeout", "20"], { allowFail: true });
    if (!keep) removeRunDir(runDir, base);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const tenantDir = join(runDir, "tenant");
    mkdirSync(runDir, { recursive: true });
    const fixturePath = join(runDir, "tenant.fixture.yaml");
    writeRunFixture(fixturePath, issuer);
    materializeTenantDir({ fixturePath, tenantDir });
    const tenant = loadTenant(tenantDir);
    mkdirSync(stateDir, { recursive: true });

    // The credentials, as an administrator's clients directory holds them. The provider's client is the one the double is started with; the session secret and the Settings key
    // are made by the render's own functions, as `veractl render` makes them; everything else is a stand-in nothing here dials.
    const { env: installEnv, ...where } = composeWhere({ runDir, tenantDir });
    writeStandInCredentialFiles(where.clientsDir, tenant);
    // The keys compose mounts into the head.
    ensureIdentityKeys(tenant.id, { home: configHome(installEnv, where.home) });
    const clientSecret = randomBytes(24).toString("base64url");
    const credentialFile = (ref) => resolveCredentialPath(where.clientsDir, tenant, tenant.credentials[ref]);
    writeFileSync(credentialFile("OIDC_CLIENT_ID"), `${CLIENT_ID}\n`, { mode: 0o600 });
    writeFileSync(credentialFile("OIDC_CLIENT_SECRET"), `${clientSecret}\n`, { mode: 0o600 });
    rmSync(credentialFile(OIDC_SESSION_SECRET_REF));
    rmSync(credentialFile("SETTINGS_API_KEY"));
    ensureOidcSessionSecret(tenant, where.clientsDir);
    ensureSettingsKey(tenant, where.clientsDir);
    const settingsKey = readFileSync(credentialFile("SETTINGS_API_KEY"), "utf8").trim();

    let envText;
    if (breakWhat === "password-override") {
      const broken = join(runDir, "librechat.env.tmpl");
      const line = renderTemplateWithoutLine({ templatePath: DEFAULT_TEMPLATE_PATH, outPath: broken, prefix: "ALLOW_EMAIL_LOGIN_OVERRIDE=" });
      log(`--break password-override: line ${line} of the env template removed for this run only`);
      envText = renderEnv(tenant, { template: broken });
    } else {
      envText = renderEnv(tenant);
    }
    // `LOGIN_MAX`: the head allows 7 sign-ins in 5 minutes per address, and the proof makes more than that on purpose, refusals included.
    writeFileSync(join(stateDir, "librechat.env"), `${patchEnv(envText, { origin, mongoUri, meiliUrl, keepAuth: true })}\nLOGIN_MAX=200\n`);
    writeFileSync(join(stateDir, "librechat.yaml"), patchLibrechatYaml(renderLibrechat(tenant), { origin }));
    const { path: secretsPath } = renderSecrets(tenant, { clientsDir: where.clientsDir, outDir: stateDir });
    if (breakWhat === "session-secret") {
      writeFileSync(secretsPath, readFileSync(secretsPath, "utf8").split("\n").filter((line) => !line.startsWith(`${OIDC_SESSION_SECRET_REF}=`)).join("\n"), { mode: 0o600 });
      log("--break session-secret: OPENID_SESSION_SECRET removed from the rendered secrets for this run only");
    }
    // The four secrets the head validates at boot and the one Meilisearch reads from the same file, which no tenant credential carries (`writeStandInSecrets` in ci-boot).
    appendFileSync(secretsPath, [`CREDS_KEY=${randomBytes(32).toString("hex")}`, `CREDS_IV=${randomBytes(16).toString("hex")}`, `JWT_SECRET=${randomBytes(32).toString("hex")}`, `JWT_REFRESH_SECRET=${randomBytes(32).toString("hex")}`, `MEILI_MASTER_KEY=${randomBytes(32).toString("hex")}`, ""].join("\n"));
    writeFileSync(join(stateDir, "image"), `${base}\n`);

    const stack = composeProfileLines(tenant, { ...where, env: installEnv, values: serviceValues(tenant, where), outDir: stateDir, data: dataDir });
    writeFileSync(
      join(stateDir, "compose.env"),
      composeEnvContent(tenant, { outDir: stateDir, repoRoot: REPO_ROOT, image: base, data: dataDir, pushState: join(dataDir, "push"), stack }),
    );
    prepareBindMounts(dataDir);

    makeProviderCertificate(tlsDir);
    mkdirSync(configDir, { recursive: true });
    chmodSync(configDir, 0o755);
    const configFile = join(configDir, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ clientId: CLIENT_ID, clientSecret, redirectUri: `${origin}/oauth/openid/callback`, issuer, port: idpPort, settingsKey, settingsPort: tenant.settings.port }),
    );
    chmodSync(configFile, 0o644);

    writeFileSync(
      join(runDir, "compose.ci.yml"),
      composeOverlayYaml({ project, apiPort, stamp: { commit: base, branch: `oidc-${runId}`, date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), mongoUri, meiliUrl } }),
    );
    writeFileSync(join(runDir, "compose.idp.yml"), idpOverlayYaml({ project, image: base, idpPort, tlsDir, configDir }));

    const resolved = parseYaml(sh("docker", [...composeArgs, "config"], { capture: true }).stdout.replace(/^#.*\n/gm, ""));
    assertOverlayApplied(resolved, { apiPort, project, mongoUri, meiliUrl });
    assertIdpWiring(resolved, { idpPort });
    log(`compose project ${project} resolves with the boot overlay and the provider double applied`);

    started = true;
    sh("docker", [...composeArgs, "up", "-d", ...BOOTED_SERVICES, "idp"]);
    try {
      await waitForHealth(`${origin}/health`, HEALTH_TIMEOUT_MS);
    } catch (err) {
      sh("docker", [...composeArgs, "ps", "-a"], { allowFail: true });
      sh("docker", [...composeArgs, "logs", "--tail", "60", "api", "idp"], { allowFail: true });
      throw err;
    }
    log(`stack ready at ${origin}, provider at ${issuer}`);

    return {
      origin,
      project,
      issuer,
      ca: readFileSync(join(tlsDir, "cert.pem"), "utf8"),
      tenant,
      container: `${project}-api`,
      credentialDir: join(where.clientsDir, tenant.id),
      logs: () => sh("docker", [...composeArgs, "logs", "--tail", "80", "api"], { allowFail: true }),
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}

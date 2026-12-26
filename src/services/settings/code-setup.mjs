// What an administrator sets up of Vera Code from Settings that is more than editing a value: the tracker's keys, the runs' GitHub App, a
// project's delivery token and the voices that get the chat's tools (docs/develop/servers/settings.md, "Setting up Vera Code"). Each is one change of
// the tenant file, made by the service from a few checked values: the caller never names a path, a credential or a file, and a value is
// sealed in the vault and never answered back. All of them take an administrator: settings.write, credentials.write and users.manage.
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { createGitHubApp } from "../code/github-app.mjs";
import { tokenProblem } from "../code/github-check.mjs";
import { credentialOf } from "../../providers/model-providers.mjs";
import { CODE_REF_PREFIX, DEFAULT_CODE_PORT, appCredentials, isCodeService } from "../../tenant/tenant.mjs";
import { refsOfServer } from "./servers.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";

const ADMIN = [CAPABILITY.write, CAPABILITY.credentials, CAPABILITY.users];
const LINEAR_KEYS = { clientId: "Client ID", clientSecret: "Client secret", webhookSecret: "Webhook signing secret" };
const APP_KEY = { ref: `${CODE_REF_PREFIX}GITHUB_APP_KEY`, file: "code-github-app.pem" };
/** The client secret people sign in to the App with (docs/develop/servers/code-access.md). */
const APP_SECRET = { ref: `${CODE_REF_PREFIX}GITHUB_CLIENT_SECRET`, file: "code-github-client.secret" };
const LINEAR_REFS = { clientId: `${CODE_REF_PREFIX}LINEAR_CLIENT_ID`, clientSecret: `${CODE_REF_PREFIX}LINEAR_CLIENT_SECRET`, webhookSecret: `${CODE_REF_PREFIX}LINEAR_WEBHOOK_SECRET` };
/** A project's token: its id, cut, with a hash of the whole of it, so two long ids never share one. */
const tokenRef = (id) => `${CODE_REF_PREFIX}TOKEN_${id.toUpperCase().replaceAll("-", "_").slice(0, 30)}_${createHash("sha256").update(id).digest("hex").slice(0, 8).toUpperCase()}`;
/** The bearer of the chat's Vera Code tools, the installation's own: made here when a voice first gets them. */
export const CODE_TOOLS_REF = "CODE_API_KEY";
/** The bearer of the code reader (`features.codeReader`), the installation's own: made here when reading is first turned on. */
export const CODE_READER_REF = "CODE_READER_API_KEY";
/** The history's kind of a change that took a replaced key's entry away. */
export const CODE_KEYS_KIND = "code-keys";

const invalid = (message, path, code = "invalid") => new ChangeError(message, { code, status: 422, problems: [{ ...(path ? { path } : {}), message }] });

/** One line of printable characters, as every key of these is. */
function key(value, name) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^[\x21-\x7e]{8,512}$/.test(text)) throw invalid(`${name}: paste it whole, on one line and with no spaces`, name);
  return text;
}

const TOKEN_REFUSALS = {
  token_refused: () => "GitHub refuses this token",
  token_no_repo: (repo) => `the token does not see ${repo}`,
  token_no_write: (repo) => `the token cannot merge on ${repo}: give it Contents and Pull requests, read and write`,
  unreachable: () => "GitHub did not answer, so the token could not be checked and nothing was saved",
};

/**
 * @param {object} deps
 * @param {(caller: object, request: object, options: object) => Promise<object>} deps.change - `settings.mjs`'s.
 * @param {(tenant: object, email: string, capability: string) => boolean} deps.can
 * @param {object} deps.credentials - `createCredentials`.
 * @param {() => Promise<{ tenant: object }>} deps.current - the configuration as it is now.
 * @param {{ record: (entry: object) => void }} deps.audit
 * @param {typeof fetch} [deps.fetch] - GitHub's, injected by tests.
 */
/** The `code` server a tenant file carries for the `code_status` tool. */
export const codeServerEntry = (tenantId, port) => ({
  name: "code",
  transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` },
  auth: { kind: "header", header: "Authorization", ref: CODE_TOOLS_REF, scheme: "Bearer" },
  healthcheck: { tool: "code_status", args: {} },
  chatMenu: false,
  timeout: 60000,
  identity: tenantId,
  writeTools: [],
});

export function createCodeSetup({ change, current, can, credentials, audit, fetch: send = fetch }) {
  const refuse = () => new ChangeError("only an administrator sets up Vera Code", { code: "forbidden", status: 403 });
  const administers = (tenant, caller) => ADMIN.every((capability) => can(tenant, caller.email, capability));

  /**
   * The configuration, to an administrator with Vera Code on; asked before anything of what they sent is looked at or sent anywhere.
   * `code: false` for the GitHub App, which also reads linked repositories where Vera Code is off.
   */
  async function gate(caller, action, { code = true } = {}) {
    const { tenant } = await current();
    if (!tenant || !administers(tenant, caller)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: {} });
      throw refuse();
    }
    if (code && !tenant.features.code) throw invalid("turn Vera Code on first");
    return tenant;
  }

  /** One change made from `plan(cur)`, which may refuse; `action` is what the audit trail calls it. */
  const apply = (caller, action, request, plan, { code = true } = {}) => {
    const internal = {
      action,
      plan: (cur) => {
        if (!administers(cur.tenant, caller)) throw refuse();
        if (code && !cur.tenant.features.code) throw invalid("turn Vera Code on first");
        return plan(cur, internal);
      },
    };
    return change(caller, request, { internal });
  };

  /**
   * The App written to the configuration: its values, and the credentials of its key and of the secret people sign in with. What it
   * pointed at before and nothing else names goes. A new id keeps nothing of the App it replaces.
   */
  const keepApp = (caller, action, { appId, privateKey, slug, clientId, clientSecret }) => {
    const credentialValues = [...(privateKey ? [{ ref: APP_KEY.ref, action: "set", value: privateKey }] : []), ...(clientSecret ? [{ ref: APP_SECRET.ref, action: "set", value: clientSecret }] : [])];
    return apply(
      caller,
      action,
      { credentials: credentialValues },
      (cur, internal) => {
        const was = cur.tenant.code.githubApp;
        const kept = was && (appId === undefined || String(was.appId) === String(appId)) ? was : {};
        if (!privateKey && !kept.privateKey) throw invalid("set up the App's ID and private key first");
        const next = {
          appId: appId === undefined ? kept.appId : Number(appId),
          privateKey: privateKey ? APP_KEY.ref : kept.privateKey,
          ...((slug ?? kept.slug) ? { slug: slug ?? kept.slug } : {}),
          ...(clientSecret ? { clientId, clientSecret: APP_SECRET.ref } : kept.clientSecret ? { clientId: kept.clientId, clientSecret: kept.clientSecret } : {}),
        };
        return [
          ...(privateKey ? entry(cur, APP_KEY.ref, APP_KEY.file, ["githubApp", "privateKey"]) : []),
          ...(clientSecret ? entry(cur, APP_SECRET.ref, APP_SECRET.file, ["githubApp", "clientSecret"]) : []),
          { op: "set", path: ["code", "githubApp"], value: next },
          ...retire(cur, was?.privateKey, next.privateKey, ["githubApp", "privateKey"], internal),
          ...retire(cur, was?.clientSecret, next.clientSecret, ["githubApp", "clientSecret"], internal),
        ];
      },
      { code: false },
    );
  };

  /**
   * The op that takes away the entry of `was`, a key a field of `code` no longer points at, when nothing else names it: left there it would
   * be a line of the head's environment. Its value was typed once and is not kept by the file, so the change is marked as one that is not
   * undone (`CODE_KEYS_KIND`).
   */
  const retire = (cur, was, next, field, internal) => {
    if (!was || was === next) return [];
    const code = structuredClone(cur.config.code ?? {});
    const at = field.slice(0, -1).reduce((node, key) => node?.[key], code);
    if (at) delete at[field.at(-1)];
    const rest = JSON.stringify({ ...cur.config, credentials: undefined, code });
    if (new RegExp(`(?<![A-Za-z0-9_])${was.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`).test(rest)) return [];
    internal.kind = CODE_KEYS_KIND;
    return [{ op: "unset", path: ["credentials", was] }];
  };

  /**
   * A `credentials` entry for `ref` when the file lists none. Refused when anything but the field being written names it already (`field`
   * is its path in `code`), so no value typed here replaces somebody else's.
   */
  const entry = (cur, ref, file, field) => {
    const servers = (cur.tenant.servers ?? []).filter((server) => !isCodeService(server));
    const code = structuredClone(cur.tenant.code);
    for (const path of field ? [field] : []) {
      const at = path.slice(0, -1).reduce((node, key) => node?.[key], code);
      if (at) delete at[path.at(-1)];
    }
    const others = [
      ...servers.flatMap(refsOfServer),
      ...(cur.tenant.models?.providers ?? []).map(credentialOf),
      ...code.installations.flatMap(({ app }) => appCredentials(app ?? {})),
      ...code.projects.map((project) => project.credential),
      code.githubApp?.privateKey,
      code.githubApp?.clientSecret,
    ];
    if (others.includes(ref)) throw invalid(`the credential ${ref} is already used elsewhere in the configuration: change that first`);
    return Object.hasOwn(cur.config.credentials ?? {}, ref) ? [] : [{ op: "set", path: ["credentials", ref], value: file }];
  };

  return {
    /** The keys of Vera's app in Linear: adds the installation, or replaces the keys of the one this made. */
    async linear(caller, body) {
      await gate(caller, "code.linear");
      const values = Object.fromEntries(Object.entries(LINEAR_KEYS).map(([field, name]) => [field, key(body?.[field], name)]));
      const refs = LINEAR_REFS;
      const request = { credentials: Object.entries(refs).map(([field, ref]) => ({ ref, action: "set", value: values[field] })) };
      return apply(caller, "code.linear", request, (cur) => {
        const installations = cur.tenant.code.installations;
        const linear = installations.find((each) => each.tracker === "linear");
        if (linear && appCredentials(linear.app).some((ref) => !Object.values(refs).includes(ref))) throw invalid("Linear is already set up with keys the configuration names itself: change them in the tracker's row");
        const own = installations.indexOf(linear);
        const ops = Object.entries(refs).flatMap(([field, ref]) => entry(cur, ref, `code-linear-${field.toLowerCase()}.secret`, linear && ["installations", own, "app", field]));
        if (linear) return ops;
        const id = installations.some((each) => each.id === "linear") ? "linear-app" : "linear";
        const added = { id, tracker: "linear", app: refs };
        return [...ops, cur.config.code?.installations ? { op: "append", path: ["code", "installations"], value: added } : { op: "set", path: ["code", "installations"], value: [added] }];
      });
    },

    /** The installation's GitHub App: its id and private key, both tried on GitHub before anything is saved. */
    async githubApp(caller, body) {
      await gate(caller, "code.github-app", { code: false });
      const appId = String(body?.appId ?? "").trim();
      if (!/^[1-9][0-9]{0,15}$/.test(appId)) throw invalid("App ID: it is the number on the App's page", "appId");
      const pem = typeof body?.privateKey === "string" ? `${body.privateKey.replace(/\r\n?/g, "\n").trim()}\n` : "";
      try {
        if (pem.length > 8192 || createPrivateKey(pem).asymmetricKeyType !== "rsa") throw new Error("not RSA");
      } catch {
        throw invalid("Private key: paste the whole .pem file GitHub gave you", "privateKey");
      }
      let made;
      try {
        made = await createGitHubApp({ appId, privateKey: () => pem, fetch: send }).itself();
      } catch (error) {
        if (error.status === 401 || error.status === 404) throw invalid("GitHub refuses this App ID and private key: check that the .pem file is this App's", "privateKey");
        throw invalid("GitHub did not answer, so the key could not be checked and nothing was saved");
      }
      return keepApp(caller, "code.github-app", { appId, privateKey: pem, slug: made.slug });
    },

    /** The App's client id and secret, which let people sign in to it and link repositories. Only a sign-in can try them. */
    async githubSignIn(caller, body) {
      const tenant = await gate(caller, "code.github-sign-in", { code: false });
      if (!tenant.code.githubApp) throw invalid("set up the App's ID and private key first");
      const clientId = key(body?.clientId, "Client ID");
      const clientSecret = key(body?.clientSecret, "Client secret");
      const slug = typeof body?.slug === "string" && /^[A-Za-z0-9-]{1,60}$/.test(body.slug.trim()) ? body.slug.trim() : undefined;
      return keepApp(caller, "code.github-sign-in", { clientId, clientSecret, slug });
    },

    /** Turns on or off the code reader, which reads the linked repositories for chats, with its bearer made the first time. */
    async reading(caller, body) {
      const tenant = await gate(caller, "code.reading", { code: false });
      if (typeof body?.on !== "boolean") throw invalid("on is true or false");
      const make = body.on && credentials.list(tenant).find((row) => row.ref === CODE_READER_REF)?.set !== true;
      const request = make ? { credentials: [{ ref: CODE_READER_REF, action: "set", value: randomBytes(32).toString("hex") }] } : {};
      return apply(
        caller,
        "code.reading",
        request,
        (cur) => [...(body.on ? entry(cur, CODE_READER_REF, "code-reader.token") : []), { op: "set", path: ["features", "codeReader"], value: body.on }],
        { code: false },
      );
    },

    /** The App GitHub made from this installation's manifest (`github-accounts.mjs`), as GitHub answered it. */
    async githubAppMade(caller, { appId, privateKey, slug, clientId, clientSecret }) {
      await gate(caller, "code.github-app-made", { code: false });
      return keepApp(caller, "code.github-app-made", { appId, privateKey, slug, clientId, clientSecret });
    },

    /** A project's delivery token, tried on each of its repositories before it is saved. */
    async projectToken(caller, id, body) {
      const tenant = await gate(caller, "code.token");
      const project = tenant.code.projects.find((each) => each.id === id);
      if (!project) throw new ChangeError("there is no such project", { code: "not_found", status: 404 });
      const value = key(body?.value, "Token");
      for (const { repo } of project.repos) {
        const problem = await tokenProblem(value, repo, { fetch: send });
        if (problem) throw invalid(TOKEN_REFUSALS[problem](repo), "value");
      }
      const ref = tokenRef(id);
      return apply(caller, "code.token", { credentials: [{ ref, action: "set", value }] }, (cur, internal) => {
        const index = cur.tenant.code.projects.findIndex((each) => each.id === id);
        if (index < 0) throw new ChangeError("there is no such project", { code: "not_found", status: 404 });
        const field = ["projects", index, "credential"];
        return [
          ...entry(cur, ref, `code-token-${id}.secret`, field),
          { op: "set", path: ["code", ...field], value: ref },
          ...retire(cur, cur.tenant.code.projects[index].credential, ref, field, internal),
        ];
      });
    },

    /** Which voices get the chat's tools: the `code` server and its bearer are written with the first, and taken away with the last. */
    async voices(caller, body) {
      const tenant = await gate(caller, "code.voices");
      const wanted = body?.voices;
      if (!Array.isArray(wanted) || wanted.some((id) => typeof id !== "string") || wanted.length > 100) throw invalid("send the voices that get the tools, by id", "voices");
      const make = wanted.length > 0 && credentials.list(tenant).find((row) => row.ref === CODE_TOOLS_REF)?.set !== true;
      const request = make ? { credentials: [{ ref: CODE_TOOLS_REF, action: "set", value: randomBytes(32).toString("hex") }] } : {};
      return apply(caller, "code.voices", request, (cur) => {
        const unknown = wanted.filter((id) => !cur.tenant.voices.some((voice) => voice.id === id));
        if (unknown.length) throw invalid(`there is no voice ${unknown[0]}`, "voices");
        const at = (cur.config.servers ?? []).findIndex((server) => server?.name === "code");
        if (at >= 0 && !isCodeService(cur.config.servers[at])) throw invalid("a connector of your own is already called code: rename it first");
        const ops = (cur.config.voices ?? []).flatMap((voice, index) => {
          const has = (voice.servers ?? []).includes("code");
          const gets = wanted.includes(voice.id);
          if (has === gets) return [];
          const servers = gets ? [...(voice.servers ?? []), "code"] : voice.servers.filter((name) => name !== "code");
          return [{ op: "set", path: ["voices", index, "servers"], value: servers }];
        });
        if (wanted.length === 0) return at >= 0 ? [...ops, { op: "unset", path: ["servers", at] }] : ops;
        const port = cur.tenant.code.port ?? DEFAULT_CODE_PORT;
        const server = codeServerEntry(cur.tenant.id, port);
        return [...entry(cur, CODE_TOOLS_REF, "code.token"), ...(at >= 0 ? [] : [cur.config.servers ? { op: "append", path: ["servers"], value: server } : { op: "set", path: ["servers"], value: [server] }]), ...ops];
      });
    },
  };
}

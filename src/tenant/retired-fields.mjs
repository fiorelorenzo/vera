// The tenant fields the product no longer reads, kept only as the source of a clear refusal: a tenant file that still names one fails to load
// with a message naming the key and saying to delete it, instead of the schema's generic "unrecognized key" (`parseTenantText`).
//
// An entry is one of
//   { path: ["skillTrees", "workers"] }                      the key itself, wherever the path reaches it;
//   { path: ["roles", "*", "grants"], value: "dispatch.use" } one string inside the array the path reaches;
//   { path: ["auth", "kind"], equals: "google-sso" }         one value of a key (the key itself stays valid).
// An entry may carry `message`, the whole refusal for it, when "delete it" is not the way out (a field that was renamed says to what).
// `*` stands for every element of an array (or every value of an object) at that step. A path that is not there is skipped.
//
// A field belongs here in the change that removes its schema entry AND every reader of it.

/** @typedef {{ path: string[], value?: string, equals?: string, message?: string, server?: string }} RetiredField */

// The tools the `dispatch` server once listed (LOR-1451). LibreChat strips the server's own name from the front of a tool's name before it builds the key
// (`dispatch_repo_task` is `repo_task_mcp_dispatch`), so a voice may name either form. `server` limits an entry to the server of that name, because another
// server may list a tool that shares one of these names.
function assignmentToolEntries() {
  const tools = ["dispatch_issue", "dispatch_repo_task", "dispatch_research", "list_repos", "list_runs", "run_output", "dispatch_answer_run", "dispatch_send_to_run"];
  const keys = tools.flatMap((tool) => [`${tool}_mcp_dispatch`, `${tool.replace(/^dispatch_/, "")}_mcp_dispatch`]);
  const entries = [];
  for (const field of ["ask", "deny"]) for (const tool of tools) entries.push({ path: ["servers", "*", "approval", field], value: tool, server: "dispatch" });
  for (const field of ["readTools", "writeTools"]) for (const tool of tools) entries.push({ path: ["servers", "*", field], value: tool, server: "dispatch" });
  for (const key of new Set(keys)) {
    entries.push({ path: ["voices", "*", "eager"], value: key });
    entries.push({ path: ["voices", "*", "keep", "dispatch"], value: key });
  }
  for (const tool of tools) {
    entries.push({ path: ["voices", "*", "keep", "dispatch"], value: tool });
    entries.push({ path: ["voices", "*", "deny", "dispatch"], value: tool });
  }
  return entries;
}

/** Why a tenant file or a command that asks for the Cloudflare tunnel is refused, and the way out. */
export const TUNNEL_REMOVED =
  "the Cloudflare tunnel was removed: use deploy.ingress.kind acme (the proxy gets a public certificate; ports 80 and 443 reachable from the internet), " +
  'or internal, private or none, and delete tunnelTokenRef, tunnelCredentialsRef and tunnelId (docs/self-host/install.md, "Public access")';

const tunnelEntry = (key, extra = {}) => ({ path: ["deploy", "ingress", key], message: `deploy.ingress.${key}${extra.equals ? ` "${extra.equals}"` : ""}: ${TUNNEL_REMOVED}`, ...extra });

/** @type {readonly RetiredField[]} */
export const RETIRED_FIELDS = Object.freeze([
  // The public door is the installation's own proxy, or one the operator brings (LOR-1558).
  tunnelEntry("kind", { equals: "tunnel" }),
  tunnelEntry("tunnelTokenRef"),
  tunnelEntry("tunnelCredentialsRef"),
  tunnelEntry("tunnelId"),
  // Coding left Vera (LOR-1280): the delegation settings, the agents' environment, the role bounds on assignments' approval and the
  // two capabilities that only assignments used, and (LOR-1294) the switch of the dispatch service, which is deleted.
  { path: ["features", "dispatch"] },
  { path: ["dispatch"] },
  { path: ["containerHarness"] },
  { path: ["skillTrees", "workers"] },
  { path: ["skills", "machine"] },
  // The skills history stays in a local git repository and is never pushed (LOR-1417): the repository to push to and the credential that pushed.
  { path: ["skills", "repo"] },
  { path: ["skills", "tokenRef"] },
  { path: ["roles", "*", "approval"] },
  { path: ["access", "member", "approval"] },
  { path: ["roles", "*", "grants"], value: "dispatch.use" },
  { path: ["roles", "*", "grants"], value: "repositories.add" },
  // Company sign-in is one kind with a provider (LOR-1461): `google-sso` and its single domain and credential names became `oidc`'s.
  {
    path: ["auth", "kind"],
    equals: "google-sso",
    message:
      'auth.kind "google-sso" was removed: use auth: { kind: oidc, provider: google, allowedDomains: [<your domain>] } (docs/administer/sign-in.md); ' +
      "the single allowedDomain became the list allowedDomains, and the credentials GOOGLE_OIDC_CLIENT_ID and GOOGLE_OIDC_CLIENT_SECRET are now named OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (keep the files, change the names)",
  },
  { path: ["auth", "allowedDomain"], message: 'auth.allowedDomain was removed: use auth.allowedDomains, a list (auth: { kind: oidc, provider: google, allowedDomains: ["example.com"] })' },
  { path: ["credentials", "GOOGLE_OIDC_CLIENT_ID"], message: 'credentials.GOOGLE_OIDC_CLIENT_ID was removed: name it OIDC_CLIENT_ID (the file stays the same)' },
  { path: ["credentials", "GOOGLE_OIDC_CLIENT_SECRET"], message: 'credentials.GOOGLE_OIDC_CLIENT_SECRET was removed: name it OIDC_CLIENT_SECRET (the file stays the same)' },
  { path: ["access", "member", "grants"], value: "dispatch.use" },
  { path: ["access", "member", "grants"], value: "repositories.add" },
  ...assignmentToolEntries(),
]);

/**
 * Fields the product no longer reads and that a file may keep: the installer itself wrote them, so refusing one would stop an installation that
 * updates. The loader takes them out before it validates.
 */
export const IGNORED_FIELDS = Object.freeze([
  // The translation of a coding agent's reports (LOR-1655): coding left Vera, and nothing translates anything.
  ["models", "services", "translation"],
  // The model that wrote a paused call's card (LOR-2022): code writes the question, and Settings had written the field.
  ["models", "services", "cards"],
]);

const isContainer = (value) => value !== null && typeof value === "object";

/** Deletes every `IGNORED_FIELDS` path from a parsed tenant document, in place. */
export function dropIgnored(doc) {
  for (const path of IGNORED_FIELDS) {
    const parent = path.slice(0, -1).reduce((node, key) => (isContainer(node) ? node[key] : undefined), doc);
    if (isContainer(parent)) delete parent[path.at(-1)];
  }
}

/** `roles[1].grants`: the dotted path with array steps in brackets. */
export function retiredPathText(segments) {
  return segments.reduce((text, segment) => (typeof segment === "number" ? `${text}[${segment}]` : text ? `${text}.${segment}` : String(segment)), "");
}

function* walk(node, rest, at) {
  if (rest.length === 0) {
    yield { parent: null, key: null, at, node };
    return;
  }
  if (!isContainer(node)) return;
  const [step, ...tail] = rest;
  const keys = step === "*" ? Object.keys(node) : Object.hasOwn(node, step) ? [step] : [];
  for (const key of keys) {
    const here = [...at, Array.isArray(node) ? Number(key) : key];
    if (tail.length === 0) yield { parent: node, key, at: here, node: node[key] };
    else yield* walk(node[key], tail, here);
  }
}

/**
 * The retired fields present in a parsed tenant document, in the table's order.
 *
 * @param {unknown} doc - the parsed YAML.
 * @param {readonly RetiredField[]} [table]
 * @returns {Array<{ path: Array<string|number>, text: string, message?: string }>}
 */
export function findRetired(doc, table = RETIRED_FIELDS) {
  const found = [];
  for (const entry of table) {
    for (const hit of walk(doc, entry.path, [])) {
      if (hit.parent === null) continue;
      if (entry.server !== undefined && doc.servers[hit.at[1]]?.name !== entry.server) continue;
      const message = entry.message;
      if (entry.equals !== undefined) {
        if (hit.node === entry.equals) found.push({ path: hit.at, text: `${retiredPathText(hit.at)} (${entry.equals})`, message });
      } else if (entry.value === undefined) {
        if (!Array.isArray(hit.parent)) found.push({ path: hit.at, text: retiredPathText(hit.at), message });
      } else if (Array.isArray(hit.node) && hit.node.includes(entry.value)) {
        found.push({ path: hit.at, text: `${retiredPathText(hit.at)} (${entry.value})`, message });
      }
    }
  }
  return found;
}

/** The refusal for one retired field: the entry's own `message` when it has one, else "delete it". */
export const retiredMessage = (text, message) => message ?? `"${text}" was removed and is no longer read; delete it from the file`;

/** The refusals a parsed tenant document earns, one sentence each: empty when it names nothing retired. For a caller that asks before it changes anything (an update, a restore, the installer). */
export const retiredProblems = (doc) => findRetired(doc).map((found) => retiredMessage(found.text, found.message));

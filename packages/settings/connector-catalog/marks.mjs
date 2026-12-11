// LOR-825: the official marks the product ships, and how a connector is recognised as the service that wears one.
//
// A connector wears its service's official mark (`docs/design/DECISIONS.md`, 2026-11-09, "A connector wears its service's official mark"). Which
// service it is comes from what the connector IS, in this order, the first that answers:
//   1. the catalog entry it is exactly (`connector-catalog/index.mjs` `match`): the entry's own id is the mark's id, and a hosted entry
//      (Google accounts) wears the mark of its hosted kind;
//   2. what it is by kind: a browser mount (`isBrowserMount`, whatever the profile is called) wears Chrome's mark;
//   3. the host of its https address: a known service by suffix (`mcp.slack.com` and `slack.com` are Slack's; `acme.mcp.eu.chargebee.com` is Chargebee's);
//      a local process that bridges to a remote address (`mcp-remote https://mcp.example.com/sse`) is judged by that address;
//   4. the package a local process launches (`wix-mcp-remote`, `@sveltejs/mcp`), for a service whose server runs as a package of its own;
//   5. its hosted kind (`google-workspace` is Google's, `openwa` WhatsApp's, `telegram` Telegram's), which the installation's own containers carry
//      on an address that is no host of the service.
// The installation's own tools (memory, dispatch, pages, skills, artifacts, watch, the web search) wear no mark: the page draws an icon of its own icon set for them.
// Nothing here answers for a service that is not listed: the caller falls back to the icon the server declares, then its site's favicon, then a letter.
//
// A mark is `logos/<id>.svg`: a 48-unit white rounded tile with the vendor's own artwork in a 28-unit square at (10, 10), in the vendor's own
// colours (a multicolour mark stays multicolour), shown only through `<img>`. `sources` are the pages and files the artwork was taken from:
// the vendor's own brand, press or media-kit page or its official repository or package, or Simple Icons (CC0) where its glyph is the vendor's own.
// Trademarks stay with their owners; the product shows a mark only to say which service a connector is.

import { isBrowserMount } from "../../browser-guard/gated-tools.mjs";

const SI = "https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons";

/**
 * `hosts`: registrable domains whose every subdomain is the service's (a suffix on a label boundary, never a substring). `kinds`: hosted kinds of
 * `packages/core/hosted-servers.mjs`. `launchers`: npm packages (no version) a local process of the service is started from. `named`: marks of the same service's products that a connector's own name or title picks, for an address
 * that serves several (`mcp.atlassian.com` serves Jira and Confluence: a connector called Jira wears Jira's mark).
 * @type {ReadonlyArray<{ id: string, name: string, hosts: readonly string[], kinds: readonly string[], launchers?: readonly string[], named?: Readonly<Record<string, RegExp>>, sources: readonly string[] }>}
 */
export const MARKS = Object.freeze(
  [
    { id: "google", name: "Google", hosts: ["google.com", "googleapis.com"], kinds: ["google-workspace"], sources: ["https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg", "https://developers.google.com/identity/branding-guidelines"] },
    { id: "whatsapp", name: "WhatsApp", hosts: ["whatsapp.com"], kinds: ["openwa"], sources: [`${SI}/whatsapp.svg`] },
    { id: "telegram", name: "Telegram", hosts: ["telegram.org"], kinds: ["telegram"], sources: [`${SI}/telegram.svg`] },
    { id: "slack", name: "Slack", hosts: ["slack.com"], kinds: [], sources: ["https://upload.wikimedia.org/wikipedia/commons/d/d5/Slack_icon_2019.svg", "https://slack.com/media-kit"] },
    { id: "jira", name: "Jira", hosts: [], kinds: [], sources: ["https://www.npmjs.com/package/@atlaskit/logo (23.3.1, dist/esm/artifacts/logo-components/jira/icon.js)", "https://atlassian.design/components/logo"] },
    {
      id: "atlassian",
      name: "Atlassian",
      hosts: ["atlassian.com"],
      kinds: [],
      named: { jira: /\bjira\b/i },
      sources: ["https://www.npmjs.com/package/@atlaskit/logo (23.3.1, dist/esm/legacy-logos/atlassian/icon.js)", "https://atlassian.design/components/logo"],
    },
    { id: "wisprflow", name: "Wispr Flow", hosts: ["wisprflow.ai"], kinds: [], sources: ["https://wisprflow.ai/media-kit", "https://cdn.prod.website-files.com/682f84b3838c89f8ff7667db/6a969571376525e3e58ab7c5_Flow_Logo-black.svg"] },
    { id: "chargebee", name: "Chargebee", hosts: ["chargebee.com"], kinds: [], sources: ["https://www.chargebee.com/press/brand-guidelines", "https://www.chargebee.com/static/resources/press/chargebee-media-kit.zip (CB Logos/SVG/CB Symbol Logo Orange.svg)"] },
    { id: "stripe", name: "Stripe", hosts: ["stripe.com"], kinds: [], sources: [`${SI}/stripe.svg`] },
    { id: "linear", name: "Linear", hosts: ["linear.app"], kinds: [], sources: [`${SI}/linear.svg`] },
    { id: "notion", name: "Notion", hosts: ["notion.com", "notion.so"], kinds: [], sources: [`${SI}/notion.svg`] },
    { id: "github", name: "GitHub", hosts: ["github.com", "githubcopilot.com"], kinds: [], sources: [`${SI}/github.svg`] },
    { id: "sentry", name: "Sentry", hosts: ["sentry.dev", "sentry.io"], kinds: [], sources: [`${SI}/sentry.svg`] },
    { id: "asana", name: "Asana", hosts: ["asana.com"], kinds: [], sources: [`${SI}/asana.svg`] },
    { id: "clickup", name: "ClickUp", hosts: ["clickup.com"], kinds: [], sources: ["https://clickup.com/brand", "https://clickup.com/assets/brand/v4/Logomark-gradient.svg"] },
    { id: "monday", name: "monday.com", hosts: ["monday.com"], kinds: [], sources: ["https://monday.com/newsroom/press-kit/logos", "https://cdn.prod.website-files.com/656da6fea306219773d04208/69f1f07236c38c800a45a687_monday-logo.svg"] },
    { id: "neon", name: "Neon", hosts: ["neon.tech", "neon.com"], kinds: [], sources: ["https://neon.com/brand", "https://neon.com/favicon/favicon.svg"] },
    { id: "supabase", name: "Supabase", hosts: ["supabase.com", "supabase.co"], kinds: [], sources: [`${SI}/supabase.svg`] },
    { id: "context7", name: "Context7", hosts: ["context7.com"], kinds: [], sources: ["https://context7.com/brand", "https://context7.com/brand/context7-symbol.svg"] },
    { id: "postgres", name: "PostgreSQL", hosts: ["postgresql.org"], kinds: [], sources: [`${SI}/postgresql.svg`] },
    { id: "intercom", name: "Intercom", hosts: ["intercom.com", "intercom.io"], kinds: [], sources: ["https://www.intercom.com/intercom-marketing-site/favicons/favicon-32x32.png (Intercom's own black)", `${SI}/intercom.svg`] },
    { id: "wix", name: "Wix", hosts: ["wix.com"], kinds: [], launchers: ["wix-mcp-remote"], sources: ["https://www.wix.com/about/brand-assets", `${SI}/wix.svg`] },
    { id: "discord", name: "Discord", hosts: ["discord.com", "discord.gg", "discordapp.com"], kinds: [], sources: ["https://discord.com/branding", `${SI}/discord.svg`] },
    { id: "svelte", name: "Svelte", hosts: ["svelte.dev"], kinds: [], launchers: ["@sveltejs/mcp"], sources: ["https://svelte.dev/brand", `${SI}/svelte.svg`] },
    { id: "chrome", name: "Google Chrome", hosts: [], kinds: [], sources: ["https://www.google.com/chrome/static/images/chrome-logo-m100.svg"] },
  ].map((mark) => Object.freeze(mark)),
);

const BY_ID = new Map(MARKS.map((mark) => [mark.id, mark]));

/** The mark with `id`, or null. */
export const markById = (id) => (typeof id === "string" ? (BY_ID.get(id) ?? null) : null);

/** The mark of the service a hosted kind is, or null. */
export const markOfKind = (kind) => (typeof kind === "string" ? (MARKS.find((mark) => mark.kinds.includes(kind)) ?? null) : null);

/** The mark of the service a host belongs to (the host itself or a subdomain of one of its domains), or null. The longest domain wins. */
export function markOfHost(host) {
  if (typeof host !== "string") return null;
  const name = host.toLowerCase().replace(/\.$/, "");
  let best = null;
  let bestLength = 0;
  for (const mark of MARKS) {
    for (const domain of mark.hosts) {
      if ((name === domain || name.endsWith(`.${domain}`)) && domain.length > bestLength) {
        best = mark;
        bestLength = domain.length;
      }
    }
  }
  return best;
}

const wordsOf = (value) => (typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).filter((v) => typeof v === "string") : []);

/** The product of the same service a connector's own name or title names (`jira` for a connector called Jira), else `mark` itself. */
function narrowed(mark, server) {
  for (const [id, pattern] of Object.entries(mark.named ?? {})) {
    if ([server.name, ...wordsOf(server.title)].some((text) => typeof text === "string" && pattern.test(text))) return markById(id) ?? mark;
  }
  return mark;
}

const httpsHostOf = (text) => {
  try {
    const url = new URL(text);
    return url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
};

/**
 * The host of a server's https address, or null (an installation's own services are on `http` loopback addresses and have no host to be recognised by).
 * A local process that bridges to a remote address names it in its arguments: the first https address there is the one.
 */
function httpsHost(server) {
  const direct = httpsHostOf(server?.transport?.url);
  if (direct !== null || server?.transport?.kind !== "stdio") return direct;
  for (const arg of Array.isArray(server.transport.args) ? server.transport.args : []) {
    const host = typeof arg === "string" ? httpsHostOf(arg) : null;
    if (host !== null) return host;
  }
  return null;
}

/** The mark of the service whose package a local process of the server starts, or null (`npx -y wix-mcp-remote@latest` is Wix's). */
function markOfLauncher(server) {
  if (server?.transport?.kind !== "stdio") return null;
  const packages = new Set((Array.isArray(server.transport.args) ? server.transport.args : []).filter((arg) => typeof arg === "string").map((arg) => arg.replace(/(?<=.)@[^@/]*$/, "")));
  return MARKS.find((mark) => (mark.launchers ?? []).some((name) => packages.has(name))) ?? null;
}

/**
 * The id of the mark `server` wears, or null when no service of the list is recognised. `entry` is the catalog entry the server exactly is, when it is one.
 * @param {{ name?: string, title?: unknown, transport?: { url?: string }, hosted?: { kind?: string } }} server
 * @param {{ id: string, auth?: { kind?: string, hosted?: string } } | undefined} [entry]
 */
export function markFor(server, entry) {
  let mark = null;
  if (entry) mark = markById(entry.id) ?? (entry.auth?.kind === "hosted" ? markOfKind(entry.auth.hosted) : null);
  if (mark === null && isBrowserMount(server?.name)) mark = markById("chrome");
  if (mark === null) {
    const host = httpsHost(server);
    if (host !== null) mark = markOfHost(host);
  }
  if (mark === null) mark = markOfLauncher(server);
  if (mark === null) mark = markOfKind(server?.hosted?.kind);
  return mark === null ? null : narrowed(mark, server).id;
}

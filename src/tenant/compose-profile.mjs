// The settings of the compose installation, a box that has nothing but Docker, which is the one way Vera runs. Every
// service of the product is a compose service (`deploy/compose/compose.yml`), a reverse proxy of its own terminates TLS, and the coding agents and
// browsers run in containers of the product's own images.
//
// These schemas live here, not in `tenant.mjs`, for the reason `harness-container/config.mjs`
// does: the shape and the rules that read it sit in one file, and `tenant.mjs` imports the names.
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { CLEANUP_AT, CLEANUP_DEFAULTS, CLEANUP_SCHEDULES } from "../services/memory-gate/cleanup-schedule.mjs";
import { HOSTNAME } from "./apps-host.mjs";

export const INGRESS_KINDS = ["acme", "internal", "private", "none"];

/** The addresses that are not on the public internet: RFC 1918, the carrier-grade range a tailnet uses, loopback's absence is deliberate, and IPv6's unique local ones. */
const PRIVATE = new BlockList();
for (const [address, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]]) PRIVATE.addSubnet(address, prefix, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

/** Whether `text` is one private address of this machine's kind (not a name, not `0.0.0.0`, not a public address). */
export const isPrivateAddress = (text) => isIP(text) !== 0 && PRIVATE.check(text, isIP(text) === 6 ? "ipv6" : "ipv4");

/** Whether `text` is a range `<address>/<bits>` narrow enough to mean some proxies and not the internet. */
export function isProxyRange(text) {
  const [address, bits, ...rest] = String(text).split("/");
  const family = isIP(address);
  const n = Number(bits);
  return rest.length === 0 && family !== 0 && /^\d+$/.test(bits ?? "") && n >= (family === 4 ? 8 : 16) && n <= (family === 4 ? 32 : 128);
}

/** `deploy.ingress.address` as a list: one address, or two written as a list. */
export const listenAddresses = (ingress) => [ingress?.address ?? []].flat();

/** Whether `text` is one address of a machine to listen on: an IP address that is not the "every address" one. */
export const isListenAddress = (text) => isIP(text) !== 0 && !/^[0:.]+$/.test(text);

/** What is wrong with the addresses of kind `acme`, or "" : each is an address of this machine, and two are one IPv4 and one IPv6. */
export function acmeAddressProblem(addresses) {
  const bad = addresses.find((address) => !isListenAddress(address));
  if (bad !== undefined) return `"${bad}" is not an address of this machine to listen on (an IP address, never 0.0.0.0 or ::)`;
  return addresses.length > 1 && isIP(addresses[0]) === isIP(addresses[1]) ? "two addresses are one IPv4 and one IPv6" : "";
}

// How the head is reached from outside the box. `acme`: the proxy gets a certificate from Let's
// Encrypt for `domain` (ports 80 and 443 reachable from the internet). `internal`: the proxy
// issues a certificate from its own private CA, for a LAN, a lab or a test; clients must trust
// that CA (`docs/self-host/install.md`). `private`: the proxy listens with plain HTTP on one private address the operator names, for a load balancer (which holds the certificate) or a private
// network, and answers only the proxies the operator lists, whose forwarded headers it believes. `none`: no proxy, the head stays on `127.0.0.1:3080` and the operator brings
// their own.
export const IngressSchema = z
  .object({
    kind: z.enum(INGRESS_KINDS).default("acme").describe("How the head is reached: acme (the proxy gets a public certificate), internal (the proxy signs its own, for a LAN or a test), private (plain HTTP on a private address, behind a load balancer that holds the certificate), none (no proxy, the head stays on loopback)."),
    email: z.string().email().optional().describe("Contact address of the ACME account, told about an expiring certificate. Only with kind acme; unset, the account has none."),
    address: z.union([z.string(), z.array(z.string()).min(1).max(2)]).optional().describe("The address of this machine the proxy listens on. With kind private, which needs it, one private address such as `10.0.1.5`. With kind acme, optional: one address, or a list of one IPv4 and one IPv6, for a machine where something else holds port 80 or 443 on another address; unset, the proxy listens on all of them."),
    acmeCa: z.string().regex(/^https:\/\/[^\s{}"]+$/, "acmeCa is the https URL of an ACME directory").optional().describe("The ACME directory certificates are asked from instead of Let's Encrypt's, such as Let's Encrypt's staging one while DNS and ports are being set up. Only with kind acme; remove it to get real certificates."),
    port: z.number().int().min(1).max(65535).optional().describe("The port on that address (80 unless set). Only with kind private."),
    trustedProxies: z.array(z.string()).min(1).optional().describe("The load balancer's address ranges, such as `10.0.0.0/24`: only they are answered, and only their `X-Forwarded-*` headers are believed. Only with kind private, which needs them."),
    appsHost: z.string().regex(HOSTNAME, "appsHost is a hostname such as apps.vera.example.com").optional().describe("The name MCP Apps views are served from, apart from the head's (apps.<domain> unless set). With kind private or none, setting it says your balancer or proxy serves that name, and only then are Apps on."),
  })
  .strict();

// What the install's memory exposes beyond the head. `loopbackPorts` (off unless present) publishes Hindsight's API and UI on the host's 127.0.0.1, on these ports, for tools of the
// same machine that already speak to Hindsight directly; never on another interface. `cleanup`, when and how the memory gate tidies every archive
// (`src/services/memory-gate/cleanup.mjs`); every field has a default, so a tenant that never names it is cleaned weekly.
export const MemorySchema = z
  .object({
    database: z
      .object({
        url: z.string().min(1).describe("The name, in the credentials, of the database's connection URL (postgresql://user:password@host:5432/database?sslmode=verify-full). verify-full checks the server's certificate against the public authorities and is what a managed server takes; require encrypts and accepts whoever answers; without an sslmode the connection is encrypted only if the server offers it."),
      })
      .strict()
      .optional()
      .describe("A PostgreSQL of your own for the memory, instead of the one inside Hindsight's container. Needs features.memory; unset, the memory stays where it is. One database and one role for this installation alone. It is chosen for a new installation: a memory that exists is not moved by changing this."),
    loopbackPorts: z
      .object({
        api: z.number().int().min(1024).max(65535).describe("The host loopback port Hindsight's API is published on (8888 is where a devbox's Hindsight listens)."),
        ui: z.number().int().min(1024).max(65535).describe("The host loopback port Hindsight's UI is published on (9999 on a devbox)."),
      })
      .strict()
      .refine((p) => p.api !== p.ui, "api and ui are two ports")
      .optional()
      .describe("Opt-in: publish the install's Hindsight (API and UI) on the host's loopback only, for tools of the same machine that already speak to Hindsight directly.. Needs features.memory; unset, nothing is published."),
    cleanup: z
      .object({
        schedule: z.enum(CLEANUP_SCHEDULES).default(CLEANUP_DEFAULTS.schedule).describe("How often every memory archive is cleaned on its own: daily, weekly or off (the memory page can still start one)."),
        at: z.string().regex(CLEANUP_AT, "at is a time of day, HH:MM").default(CLEANUP_DEFAULTS.at).describe("The time of day a scheduled cleanup starts, HH:MM in the installation's time zone (locale.timezone, else UTC)."),
        staleExperienceDays: z.number().int().min(0).max(3650).default(CLEANUP_DEFAULTS.staleExperienceDays).describe("An experience (what happened in a conversation or a run) older than this many days is archived by the cleanup; 0 keeps them all. Facts about the world are never archived for their age."),
      })
      .strict()
      .optional()
      .describe("The memory cleanup: memories that say the same thing are merged into one by the memory model; duplicates, facts too short to mean anything, old experiences and accounts of past sessions are archived (Hindsight keeps them and can restore them); stuck mental models are refreshed or removed; old operation records are dropped. A failed retain is never retried."),
  })
  .strict();

/**
 * The cross-field rules of the deploy and memory blocks. Run
 * after `tenant.mjs`'s own.
 *
 * @param {{ id: string, deploy: { ingress?: { kind: string, address?: string | string[], acmeCa?: string, port?: number, trustedProxies?: string[], email?: string, appsHost?: string } }, domain: string, domainAliases?: string[], models: { providers: { kind: string }[] }, credentials: Record<string, unknown> }} tenant
 * @param {import("zod").RefinementCtx} ctx
 */
export function checkComposeProfile(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const ingress = tenant.deploy.ingress;

  if (ingress?.kind === "private") {
    if (Array.isArray(ingress.address)) issue(["deploy", "ingress", "address"], 'deploy.ingress.kind "private" listens on one address, not a list');
    else if (!ingress.address) issue(["deploy", "ingress", "address"], 'deploy.ingress.kind "private" needs address, the private address of this machine to listen on');
    else if (!isPrivateAddress(ingress.address)) issue(["deploy", "ingress", "address"], `deploy.ingress.address "${ingress.address}" is not a private address (10/8, 172.16/12, 192.168/16, 100.64/10 or an IPv6 fc00::/7): plain HTTP is never served on a public one`);
    if (!ingress.trustedProxies) issue(["deploy", "ingress", "trustedProxies"], 'deploy.ingress.kind "private" needs trustedProxies, the address ranges of the load balancer in front of it');
    else for (const range of ingress.trustedProxies) if (!isProxyRange(range)) issue(["deploy", "ingress", "trustedProxies"], `deploy.ingress.trustedProxies "${range}" is not a range such as 10.0.0.0/24 (at least /8, or /16 for IPv6)`);
  } else {
    if (ingress?.kind === "acme") {
      const problem = acmeAddressProblem(listenAddresses(ingress));
      if (problem) issue(["deploy", "ingress", "address"], `deploy.ingress.address: ${problem}`);
    } else if (ingress?.address !== undefined) issue(["deploy", "ingress", "address"], `deploy.ingress.address is only used with kind "acme" or "private" (kind is "${ingress.kind}")`);
    for (const key of ["port", "trustedProxies"]) if (ingress?.[key] !== undefined) issue(["deploy", "ingress", key], `deploy.ingress.${key} is only used with kind "private" (kind is "${ingress.kind}")`);
  }
  if (ingress?.appsHost) {
    const own = [tenant.domain, ...(tenant.domainAliases ?? [])].map((name) => name.toLowerCase().replace(/\.$/, ""));
    if (own.includes(ingress.appsHost.toLowerCase())) issue(["deploy", "ingress", "appsHost"], "deploy.ingress.appsHost is one of the head's own names: a view needs another origin than the head's");
  }
  if (ingress?.email && ingress.kind !== "acme") {
    issue(["deploy", "ingress", "email"], `deploy.ingress.email is only used with kind "acme" (kind is "${ingress.kind}")`);
  }

  if (ingress?.acmeCa && ingress.kind !== "acme") {
    issue(["deploy", "ingress", "acmeCa"], `deploy.ingress.acmeCa is only used with kind "acme" (kind is "${ingress.kind}")`);
  }

  if (tenant.memory?.loopbackPorts && !tenant.features?.memory) {
    issue(["memory", "loopbackPorts"], "memory.loopbackPorts publishes the install's own Hindsight: it needs features.memory on");
  }
  const database = tenant.memory?.database;
  if (database && !tenant.features?.memory) issue(["memory", "database"], "memory.database is where the install's own Hindsight keeps the memory: it needs features.memory on");
  if (database && tenant.credentials[database.url] === undefined) issue(["memory", "database", "url"], `memory.database.url names "${database.url}", which is not in credentials`);
}

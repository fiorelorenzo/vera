// The connect service's file (docs/develop/servers/connect.md): its public address, the tenants it serves and the provider apps whose secrets it holds. A
// secret is a file the config names, never a value in it.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** HTTPS, or plain HTTP to this machine (a test, a development run). */
const address = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return !url.username && !url.search && !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
  }, "an https address (http only on loopback) with no credentials, query or fragment");

/** An MCP server's address, compared whole: one that may receive the app's tokens. */
const serverAddress = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
  }, "an https address (http only on loopback) with no credentials")
  .transform((value) => new URL(value).href);

const Schema = z
  .object({
    /** Where browsers, providers and tenants reach the service; the return address registered with every provider is `<publicUrl>/callback`. */
    publicUrl: address,
    listen: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8350),
    stateDir: z.string().min(1),
    keyFile: z.string().min(1),
    tenants: z.record(z.string().regex(NAME), z.object({ url: address, keyring: z.string().min(1) }).strict()),
    providers: z.record(
      z.string().regex(NAME),
      z
        .object({
          clientId: z.string().min(1),
          clientSecretFile: z.string().min(1),
          authorizationUrl: address,
          tokenUrl: address,
          revocationUrl: address.optional(),
          tokenAuth: z.enum(["client_secret_post", "client_secret_basic"]).default("client_secret_post"),
          pkce: z.boolean().default(true),
          /** What the app is registered for: a tenant may ask for less, never for more. */
          scopes: z.string().regex(/\S/),
          /**
           * The only MCP server addresses this app's tokens are for. A tenant's admin, and a person with a connector of their own, choose a server's
           * address; the app is Vera's, so the service and not their configuration says which may receive its tokens.
           */
          servers: z.array(serverAddress).min(1),
          /** Added to the authorization address (`access_type=offline`, `prompt=consent`). */
          params: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();

/** @typedef {z.infer<typeof Schema>} ConnectConfig */

/** `text` of the file at `path`, validated; the paths it names are resolved against its folder. */
export function parseConfig(text, path) {
  const config = Schema.parse(JSON.parse(text));
  const here = (file) => resolve(dirname(path), file);
  config.stateDir = here(config.stateDir);
  config.keyFile = here(config.keyFile);
  for (const tenant of Object.values(config.tenants)) tenant.keyring = here(tenant.keyring);
  for (const app of Object.values(config.providers)) app.clientSecretFile = here(app.clientSecretFile);
  return config;
}

/**
 * The file as it is at each call, parsed once for each content. A file that stops parsing leaves the last good one standing and is said.
 * @param {string} path
 * @param {(event: object) => void} [log]
 * @returns {() => ConnectConfig}
 */
export function configReader(path, log = () => {}) {
  let text = readFileSync(path, "utf8");
  let config = parseConfig(text, path);
  return () => {
    let next;
    try {
      next = readFileSync(path, "utf8");
      if (next !== text) config = parseConfig(next, path);
      text = next;
    } catch (error) {
      log({ event: "config_kept", reason: error.name });
    }
    return config;
  };
}

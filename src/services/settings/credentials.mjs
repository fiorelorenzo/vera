// The credentials of a tenant as the Settings area sees them, and the only code that writes one.
//
// What the head can learn about a credential is whether it is set, when it last changed, whether it is the head's to change
// and what uses it, never its value: `list` has no path that reads one (it looks at the file's existence, size and time, and for
// a file of the tenant's own folder its first bytes, to tell a vault envelope from a hand-made file; a `{ path }` entry, which the
// installation keeps in another folder, is only stat-ed). The one reader of a value is `readValue`, for the connector test, which
// sends it to the connector's own address and nowhere else. A value goes in through `set`, encrypted by the vault
// (`src/secrets/vault.mjs`) into the file the renderer reads,
// `<credentials dir>/<tenant>/<file the tenant names>`, and out only through the renderer, into `secrets.env`.
import { closeSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { MAX_CREDENTIAL_BYTES, credentialAad, isEnvelope, readCredential, writeVaultCredential } from "../../secrets/vault.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { OIDC_CREDENTIAL_REFS } from "../../tenant/tenant.mjs";
import { NEW_REF, installationRefs, managedRefs, writableRefs } from "./changes.mjs";

/** Where, in the tenant's configuration, a credential is used: `servers[i]` becomes the server's name, the rest a path. */
export function usedBy(config, ref) {
  const found = new Set();
  const walk = (node, path) => {
    if (node === ref && path[0] !== "credentials") {
      if (path[0] === "servers" && typeof path[1] === "number") found.add(`server ${config.servers?.[path[1]]?.name ?? path[1]}`);
      else if (path[0] === "auth") found.add("sign-in");
      else if (path[0] === "inbox") found.add("notifications");
      else found.add(path.map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${p}` : p)).join(""));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) walk(v, [...path, Array.isArray(node) ? Number(k) : k]);
    }
  };
  walk(config, []);
  return [...found].sort();
}

function peek(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(32);
    const n = readSync(fd, buf, 0, 32, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {{ tenant: object, env?: NodeJS.ProcessEnv }} options `tenant` is the loaded tenant (what the renderer uses).
 */
export function createCredentials({ env = process.env } = {}) {
  const dirOf = () => installClientsDir(env);

  /** The path of a plain credential, or null when the entry is a `{ path }` into another tenant's directory. */
  function fileOf(tenant, ref) {
    const value = tenant.credentials[ref];
    if (typeof value !== "string") return null;
    return resolveCredentialPath(dirOf(), tenant, value);
  }

  /** The file a `{ path }` entry points at, or null for a plain entry or a path that would leave the clients directory. */
  function sharedFileOf(tenant, ref) {
    const value = tenant.credentials[ref];
    if (value === null || typeof value !== "object") return null;
    const root = resolve(dirOf());
    const file = resolveCredentialPath(root, tenant, value);
    return file.startsWith(`${root}${sep}`) ? file : null;
  }

  /**
   * A credential's value, for the one thing that sends it somewhere on the person's behalf (the connector test, to the connector's own
   * address). Null when there is no file or it is empty. It is returned to the service's own code and never to a caller.
   */
  function readValue(tenant, ref) {
    const file = fileOf(tenant, ref) ?? sharedFileOf(tenant, ref);
    if (file === null) return null;
    try {
      const value = readCredential(file, { aad: credentialAad(tenant.id, ref), tenant, env });
      return value === "" ? null : value;
    } catch {
      return null;
    }
  }

  /**
   * The same value as `readValue`, for the one reader that must tell a missing value from one that cannot be opened (`secrets.mjs`): null when there is no file or it is
   * empty, and an error (naming nothing secret) when the file is there and does not open with this key for this tenant and name.
   */
  function readValueStrict(tenant, ref) {
    const file = fileOf(tenant, ref) ?? sharedFileOf(tenant, ref);
    if (file === null) return null;
    try {
      const value = readCredential(file, { aad: credentialAad(tenant.id, ref), tenant, env });
      return value === "" ? null : value;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  /** Each credential's state; never a value. `config` is the raw parsed configuration, for what uses each. */
  function list(tenant, config = tenant) {
    const managed = managedRefs(tenant);
    const editable = writableRefs(tenant);
    const installation = installationRefs(tenant);
    return Object.keys(tenant.credentials)
      .sort()
      .map((ref) => {
        const own = fileOf(tenant, ref);
        // A `{ path }` entry is a file another folder of the clients directory keeps: the installation's, never the head's. Its state is
        // read from the file's existence, size and time only; the head never opens it.
        const shared = own === null ? sharedFileOf(tenant, ref) : null;
        const file = own ?? shared;
        let stat = null;
        let sealed = false;
        if (file) {
          try {
            stat = statSync(file);
            if (own) sealed = isEnvelope(peek(file));
          } catch {
            stat = null;
          }
        }
        // The OAuth client of company sign-in is changed from the Sign-in area, where the owner tests it first.
        const signIn = tenant.auth?.kind === "oidc" && OIDC_CREDENTIAL_REFS.includes(ref);
        return {
          ref,
          set: stat !== null && stat.size > 0,
          updatedAt: stat ? stat.mtime.toISOString() : null,
          // `vault`: typed in the head, encrypted. `file`: put there by hand or by the installer.
          source: stat === null ? null : sealed ? "vault" : "file",
          // The head changes only what a connector or a sign-in reads; the rest belongs to the installation.
          editable: !signIn && why(tenant, ref, { managed, editable }) === null,
          reason: why(tenant, ref, { managed, editable }),
          ...(signIn ? { signIn: true } : {}),
          // The installation's own, which Vera Code is not pointed at (`code.mjs`), so the head does not offer it as a project's token.
          ...(installation.has(ref) ? { installation: true } : {}),
          usedBy: usedBy(config, ref),
          // True for a file the installation keeps in another folder (a `{ path }` entry), which is set when it exists and has bytes.
          shared: own === null,
        };
      });
  }

  /** Why the head may not write `ref`, or null. Reasons are for the person; they say nothing of a value. */
  function why(tenant, ref, { managed = managedRefs(tenant), editable = writableRefs(tenant) } = {}) {
    if (!Object.hasOwn(tenant.credentials, ref)) return "there is no credential with that name; add it to the configuration first";
    if (managed.has(ref)) return `${ref} belongs to the installation and is not changed from the head`;
    const file = fileOf(tenant, ref);
    if (file === null) return `${ref} is a file the installation keeps in another folder, so the head does not write it`;
    if (!editable.has(ref) && !NEW_REF.test(ref)) return `${ref} is not the key of a connector, so it is the operator's`;
    const sharer = Object.keys(tenant.credentials).find((other) => other !== ref && fileOf(tenant, other) === file);
    if (sharer) return `${ref} shares its file with ${sharer}, so a change to one would change both; the operator separates them`;
    return null;
  }

  const check = (tenant, ref) => why(tenant, ref);
  /** Whether `ref` is the key of the GitHub App Vera Code's runs use, and so may be a PEM file. */
  const isPem = (tenant, ref) => tenant?.code?.githubApp?.privateKey === ref;

  /** Why a value is not deleted from the head, or null. The OAuth client of company sign-in is replaced, never deleted: with it gone nobody can sign in, and the way back is the operator's file edit. */
  const removal = (tenant, ref) => (tenant?.auth?.kind === "oidc" && OIDC_CREDENTIAL_REFS.includes(ref) ? `${ref} is the OAuth client of the sign-in: replace its value, it is not deleted from here (without it nobody can sign in)` : null);

  /** Validates a value without keeping it: a reason it is refused, or null. */
  function checkValue(value, { pem = false } = {}) {
    if (typeof value !== "string" || value.trim().length === 0) return "type the credential";
    if (Buffer.byteLength(value, "utf8") > MAX_CREDENTIAL_BYTES) return `a credential is at most ${MAX_CREDENTIAL_BYTES / 1024} KB`;
    // A GitHub App's private key is its PEM file as GitHub gave it, and only that may have lines: it goes to the code service's own file, never to an environment.
    const lines = pem && /^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END [A-Z ]*PRIVATE KEY-----\n?$/.test(value);
    if (!lines && /[\r\n\0]/.test(value.replace(/\r?\n$/, ""))) return "a credential is one line: it has a line break or an unreadable character";
    return null;
  }

  /** True when nothing is at `file`, or what is there is a vault envelope (so a new credential never overwrites a file someone else keeps). */
  function freeForNew(file) {
    try {
      statSync(file);
    } catch {
      return true;
    }
    try {
      return isEnvelope(peek(file));
    } catch {
      return false;
    }
  }

  return {
    list,
    readValue,
    readValueStrict,
    fileOf,
    freeForNew,
    check,
    removal,
    checkValue,
    isPem,
    /** Encrypts `value` into the credential's file. Returns when it was written. */
    set(tenant, ref, value, { installation = false } = {}) {
      // `installation`: the bearer of a browser mount this service generated, which belongs to the installation (`settings.mjs`, `commitChange`); only its value is checked.
      const why = (installation ? null : check(tenant, ref)) ?? checkValue(value, { pem: isPem(tenant, ref) });
      if (why) throw new Error(why);
      writeVaultCredential(fileOf(tenant, ref), value.replace(/\r?\n$/, ""), { aad: credentialAad(tenant.id, ref), tenant, env });
    },
    /** Deletes the credential's file. */
    remove(tenant, ref, { installation = false } = {}) {
      const why = installation ? null : (removal(tenant, ref) ?? check(tenant, ref));
      if (why) throw new Error(why);
      rmSync(fileOf(tenant, ref), { force: true });
    },
  };
}

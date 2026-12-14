#!/usr/bin/env node
// The workspace service: a file area per person, a folder per voice, behind a streamable-HTTP MCP server on 127.0.0.1
// (the eight `workspace_*` tools, docs/servers/workspace.md). No loop, no outbound traffic.
// Usage: node server.mjs [--port 8330]
//
// Environment:
//   WORKSPACE_PORT           default 8330
//   WORKSPACE_DIR            the root of every person's files, absolute (default: `~/.local/state/vera/workspace`)
//   WORKSPACE_QUOTA_BYTES    files per person, default 5 GiB
//   WORKSPACE_TOKEN_FILE     the bearer key, 0600, created on first start (default: the file the tenant's `WORKSPACE_API_KEY` credential names)
//
// The served tenant (VERA_TENANT_DIR, set by the unit) says who may call, and every call must carry the head's signed identity
// naming the person: audience `workspace` with the voice claim for a voice's call, audience `workspace-files` (signed only for the Files page) for the person's view of every folder: `../../tenant/service-access.mjs`.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { serverTokenFile } from "../../tenant/tenant-dir.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace, DEFAULTS } from "./workspace.mjs";
import { createTools } from "./tools.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.WORKSPACE_PORT ?? 8330 : argv[portArg + 1]);
const dir = process.env.WORKSPACE_DIR ?? join(homedir(), ".local", "state", "vera", "workspace");
if (!isAbsolute(dir)) throw new Error(`WORKSPACE_DIR must be absolute, got ${dir}`);
const quotaBytes = Number(process.env.WORKSPACE_QUOTA_BYTES ?? DEFAULTS.quotaBytes);
if (!Number.isInteger(quotaBytes) || quotaBytes < 1) throw new Error("WORKSPACE_QUOTA_BYTES must be a positive integer");
const tokenFile = serverTokenFile("WORKSPACE_API_KEY", "WORKSPACE_TOKEN_FILE");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const access = serviceAccess({ aud: "workspace" });
const workspace = createWorkspace({ dir, quotaBytes });
const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files" }).authorize });

const server = serveMcp({
  port: PORT,
  token,
  serverName: "workspace",
  tools: tools.definitions,
  call: tools.call,
  status: () => ({ ok: true, quotaBytes }),
  onListening: (addr) => log({ level: "info", msg: "workspace MCP server listening", host: addr.address, port: addr.port, dir }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}

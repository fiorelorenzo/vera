// The real service with its desktops wired in, against the fake engine: what it removes at its start, when a person's access ends, when they are erased and when it stops.
// The leftovers are containers the engine holds and this process knows nothing of, which is what a service finds of the one before it. The voice's tools are at an address of their own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { fakeEngine } from "./desktop-engine.fixture.mjs";
import { DESKTOP_DIR, desktopLabels, desktopName } from "./desktop-shape.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../../tenant/tenant.example.yaml", import.meta.url));
const ADA = { uid: "a".repeat(24), email: "ada@example.com" };
const GRACE = { uid: "b".repeat(24), email: "grace@example.com" };

/** The example tenant with a workspace, and desktops when asked. */
function writeTenant(dir, desktop) {
  const tenant = parseYaml(readFileSync(EXAMPLE, "utf8"));
  tenant.features.workspace = true;
  tenant.features.desktop = desktop;
  tenant.credentials.WORKSPACE_API_KEY = "workspace.token";
  tenant.servers.push({
    name: "workspace",
    chatMenu: false,
    timeout: 60000,
    identity: "example-user",
    transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" },
    auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" },
    healthcheck: { tool: "workspace_list", args: {} },
    writeTools: ["delete"],
  });
  if (desktop) {
    tenant.servers.push({
      name: "desktop",
      chatMenu: false,
      timeout: 120000,
      identity: "example-user",
      transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/desktop/mcp" },
      auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" },
    });
    tenant.voices[0].servers.push("workspace", "desktop");
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(tenant));
  return tenant.id;
}

async function until(condition, what) {
  for (let i = 0; i < 500; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(what);
}

async function installation(t, { desktop = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desktop-server-"));
  const id = writeTenant(join(dir, "tenant"), desktop);
  const keys = testIdentity(id);
  const engine = fakeEngine();
  await engine.listen(join(dir, "engine.sock"));
  const workspace = join(dir, "workspace");
  let count = 0;
  /** A desktop of a person's left in the engine by an earlier service: its name. */
  const leftover = ({ uid }) => {
    const desktopId = String(++count).padStart(32, "0");
    const owner = { tenant: id, person: uid, voice: "chat", id: desktopId };
    const name = desktopName(owner);
    engine.containers.set(name, { name, body: { Labels: desktopLabels(owner) }, close: () => {} });
    return name;
  };
  let child = null;
  t.after(async () => {
    child?.kill("SIGKILL");
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start() {
    child = spawn(process.execPath, [SERVER, "--port", "0"], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ...keys.env,
        VERA_TENANT_DIR: join(dir, "tenant"),
        WORKSPACE_DIR: workspace,
        WORKSPACE_TOKEN_FILE: join(dir, "workspace.token"),
        DOCKER_HOST: `unix://${join(dir, "engine.sock")}`,
        VERA_DESKTOP_IMAGE: "vera-desktop:test",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    const port = await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        const match = (out += chunk).match(/"port":(\d+)/);
        if (match) resolve(Number(match[1]));
      });
      child.once("exit", () => reject(new Error(`the service ended: ${out}`)));
    });
    const post = async (path, who) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { [IDENTITY_HEADER]: signIdentity({ ...who, aud: "erasure" }, keys.head) } });
      return { status: res.status, body: await res.json() };
    };
    const stop = async () => {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await ended;
    };
    /** The names of the tools an MCP address of the service lists, to the holder of its bearer. */
    const tools = async (path) => {
      const bearer = readFileSync(join(dir, "workspace.token"), "utf8").trim();
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      return (await res.json()).result.tools.map((tool) => tool.name);
    };
    return { post, stop, tools };
  }

  return { engine, leftover, start, workspace };
}

test("the service removes what was left at its start, a person's when their access ends or they are erased, and everything when it stops", async (t) => {
  const { engine, leftover, start, workspace } = await installation(t);
  leftover(GRACE);
  const { post, stop } = await start();
  await until(() => engine.containers.size === 0, "the start removes what an earlier service left");

  const adas = leftover(ADA);
  const graces = leftover(GRACE);
  engine.refusesRemove = true;
  assert.equal((await post("/erase/access-ended", ADA)).status, 500, "one that will not go is not said to be done");
  engine.refusesRemove = false;
  assert.equal((await post("/erase/access-ended", ADA)).status, 200);
  assert.deepEqual([...engine.containers.keys()], [graces]);
  assert.ok(!engine.containers.has(adas));

  leftover(ADA);
  mkdirSync(join(workspace, DESKTOP_DIR, `u-${ADA.uid}`, "chat"), { recursive: true });
  const erased = await post("/erase", ADA);
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  assert.deepEqual([...engine.containers.keys()], [graces]);
  assert.equal(existsSync(join(workspace, DESKTOP_DIR, `u-${ADA.uid}`)), false);

  await stop();
  assert.equal(engine.containers.size, 0, "a stop leaves no desktop of this tenant");
});

test("with desktops turned off, the service still removes what was left of them, and its desktop address lists no tool", async (t) => {
  const { engine, leftover, start } = await installation(t, { desktop: false });
  leftover(ADA);
  const { tools } = await start();
  await until(() => engine.containers.size === 0, "the start removes what was left");
  assert.deepEqual(await tools("/desktop/mcp"), []);
});

test("with desktops on, a voice's five tools are at their own address and the file tools stay at theirs", async (t) => {
  const { start } = await installation(t);
  const { tools } = await start();
  assert.deepEqual(await tools("/desktop/mcp"), ["desktop_open", "desktop_look", "desktop_act", "desktop_save", "desktop_close"]);
  assert.ok((await tools("/mcp")).every((name) => name.startsWith("workspace_")));
});

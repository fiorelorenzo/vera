// The proof that a built browser image works on the host's architecture: starts it under the confinement `src/browsers/docker.mjs` gives it, reads a page through the
// front's `/mcp`, opens the screen as a handoff does and reads a page in the headed Chrome. A failure prints the container's log, which holds what Chrome said.
//   node deploy/browser-container/image-proof.mjs <image>
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const image = process.argv[2];
if (!image) throw new Error("usage: image-proof.mjs <image>");
const name = `vera-browser-proof-${process.pid}`;
const port = 8931;
const token = randomBytes(32).toString("hex");

async function post(path, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function tool(toolName, args) {
  const reply = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } });
  const text = reply.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
  if (reply.error || reply.result?.isError) throw new Error(`${toolName}: ${reply.error?.message ?? text}`);
  return text;
}

async function readPage(marker) {
  const opened = await tool("new_page", { url: `data:text/html,<h1>${marker}</h1>` });
  const pageId = /^(\d+): .*\[selected\]/m.exec(opened)?.[1];
  const snapshot = await tool("take_snapshot", pageId ? { pageId: Number(pageId) } : {});
  if (!snapshot.includes(marker)) throw new Error(`the snapshot does not show "${marker}":\n${snapshot}`);
  console.log(`read "${marker}"`);
}

async function healthy() {
  for (let i = 0; i < 120; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) return;
    const running = execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", name], { encoding: "utf8" }).trim();
    if (running !== "true") throw new Error("the container exited before it was healthy");
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the container was not healthy within 60 s");
}

execFileSync(
  "docker",
  ["run", "-d", "--name", name, "--init", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
    "--shm-size", "1g", "-v", "/data/profile", "-v", "/data/workspace", "-p", `127.0.0.1:${port}:8931`, "-e", "BROWSER_TOKEN", image],
  { env: { ...process.env, BROWSER_TOKEN: token }, stdio: "inherit" },
);
try {
  await healthy();
  await readPage("headless page");
  await post("/screen", { action: "open" });
  const { mode } = await post("/screen", { action: "status" });
  if (mode !== "headed") throw new Error(`after the screen opened the browser is ${mode}`);
  await readPage("headed page");
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  if (process.exitCode) spawnSync("docker", ["logs", name], { stdio: "inherit" });
  spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
}

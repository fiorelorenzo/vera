// The part of the browser isolation proof that runs INSIDE the Docker-in-Docker host, in a container of the services image on the dind's host network with
// the dind's own Docker socket (`../browser-isolation-proof.mjs` starts it). Two people, two browser containers made by the real container harness
// (`src/browsers`), a handoff holding the second person's screen open, and three neutral containers of the first person (unprivileged: no capability, read-only root, uid 1000)
// that know the second person's port and try everything that could open a page in it.
//
//   PROOF_BROWSER_IMAGE   the browser image (the front inside it is what the proof judges)
//   PROOF_PEER_IMAGE      the image the neutral containers run (any with node)
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
// The harness is the services image's own tree (`/opt/vera`), with this checkout's source files laid over it by the driver; a package's own dependencies resolve from the package.
import { ContainerBrowserSchema } from "/opt/vera/src/browsers/config.mjs";
import { createBrowserProfiles } from "/opt/vera/src/browsers/index.mjs";

const run = promisify(execFile);
const BROWSER_IMAGE = process.env.PROOF_BROWSER_IMAGE;
const PEER_IMAGE = process.env.PROOF_PEER_IMAGE;
const PEER_NETWORK = "proof-peers";
const PORTS = { alice: 19881, bob: 19882 };
const FRONT_PORT = 8931;

const master = randomBytes(32).toString("hex");
const config = ContainerBrowserSchema.parse({ secretFile: "proof-master", prefix: "proof-", image: BROWSER_IMAGE, memory: "1g", voices: { alice: { port: PORTS.alice, egress: [] }, bob: { port: PORTS.bob, egress: [] } } });
const profiles = createBrowserProfiles({ tenantId: "proof", config, masterSecret: () => master, startTimeoutMs: 120_000 });

const failures = [];
const say = (line = "") => process.stdout.write(`${line}\n`);
const expect = (ok, what) => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

/** An unprivileged container of alice: no capability, read-only root, uid 1000, `network` as asked, nothing else of the host. */
async function peer(name, network, env) {
  const args = [
    "run", "--rm", "--name", `proof-peer-${name}`, "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m",
    "--network", network, "-e", "HOME=/tmp", ...Object.keys(env).flatMap((k) => ["-e", k]), "-v", "/proof:/proof:ro", "--entrypoint", "node", PEER_IMAGE, "/proof/attack.mjs",
  ];
  const { stdout } = await run("docker", args, { env: { ...process.env, ...env }, timeout: 180_000 });
  return JSON.parse(stdout.trim().split("\n").pop());
}

/** Which of `addresses` a container reaches a service of the host on: a plain socket, so nothing the browser would ask first. */
async function reachedFrom(container, addresses, port) {
  const script = `const {connect}=require("node:net");Promise.all(process.argv.slice(1).map((host)=>new Promise((done)=>{const s=connect({host,port:${port}});const end=(v)=>{s.destroy();done(v)};s.setTimeout(4000,()=>end(null));s.on("connect",()=>end(host));s.on("error",()=>end(null))}))).then((r)=>console.log(JSON.stringify(r.filter(Boolean))))`;
  return JSON.parse((await run("docker", ["exec", container, "node", "-e", script, ...addresses], { timeout: 30_000 })).stdout);
}
/** Every IPv4 address of the host, which this container shares, and the first one of the network's subnet, where Docker puts the host. */
async function hostAddresses(network) {
  const [{ Subnet }] = JSON.parse((await run("docker", ["network", "inspect", network, "--format", "{{json .IPAM.Config}}"])).stdout);
  const mine = Object.values(networkInterfaces()).flat().filter((each) => each.family === "IPv4" && !each.internal).map((each) => each.address);
  return [...new Set([Subnet.replace(/\d+\/\d+$/, "1"), ...mine])];
}

const bridgeIpOf = async (container) => (await run("docker", ["inspect", container, "--format", '{{(index .NetworkSettings.Networks "bridge").IPAddress}}'])).stdout.trim();

try {
  say(`browser image ${BROWSER_IMAGE}`);
  if (process.env.PROOF_ONLY === "proxy") {
    // Just the sidecar's proxy port, from a container on the default bridge, with what the sidecar says about it.
    await profiles.up({ name: "bob" });
    const sidecar = "proof-proof--bob--egress";
    const sidecarIp = await bridgeIpOf(sidecar);
    say(`image of the sidecar ${(await run("docker", ["inspect", sidecar, "--format", "{{.Image}}"])).stdout.trim()}, of the browser image ${(await run("docker", ["image", "inspect", BROWSER_IMAGE, "--format", "{{.Id}}"])).stdout.trim()}`);
    const [bridge] = await peer("bridge", "bridge", { A_BEARER: "", MASTER_BEARER: "", PROOF_TARGETS: JSON.stringify([{ label: "bob's sidecar proxy port, from a container on the default bridge", base: `http://${sidecarIp}:${FRONT_PORT}`, proxy: `${sidecarIp}:3128` }]) });
    const row = bridge.rows["CONNECT example.com:443 through the sidecar's proxy port"];
    say(`proxy row: ${JSON.stringify(row)}`);
    say((await run("docker", ["logs", sidecar])).stdout);
    expect(row.status === undefined, "the sidecar's proxy port cuts a peer that is not bob's browser");
    await profiles.reset({ name: "bob" }).catch(() => {});
    say(failures.length === 0 ? "\nPROOF OK (the proxy check only)" : "\nPROOF FAILED (the proxy check only)");
    process.exit(failures.length === 0 ? 0 : 1);
  }
  say("1 two people, two browsers (made by src/browsers)");
  for (const name of ["alice", "bob"]) await profiles.up({ name });
  const tokens = { alice: await profiles.token("alice"), bob: await profiles.token("bob") };
  expect(tokens.alice !== tokens.bob && tokens.alice !== master, "alice's bearer, bob's bearer and the master secret are three different values");
  const asBob = (path, init = {}) => fetch(`http://127.0.0.1:${PORTS.bob}${path}`, { ...init, headers: { authorization: `Bearer ${tokens.bob}`, "content-type": "application/json", ...(init.headers ?? {}) }, signal: AbortSignal.timeout(15_000) });
  const toolsOf = async (port, bearer) => (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal: AbortSignal.timeout(60_000) })).status;
  expect((await toolsOf(PORTS.alice, tokens.alice)) === 200, "control: alice's own bearer drives alice's browser (POST /mcp tools/list answers 200)");
  expect((await toolsOf(PORTS.bob, tokens.bob)) === 200, "control: bob's own bearer drives bob's browser");
  expect((await toolsOf(PORTS.bob, tokens.alice)) === 401, "alice's bearer on bob's port is refused (401), though it is a valid bearer for alice");

  say("2 bob's screen is held open by a handoff (the window in which the screen's socket is the way into bob's browser)");
  await profiles.handoff({ profile: "bob" });
  const open = await (await asBob("/screen", { method: "POST", body: JSON.stringify({ action: "status" }) })).json();
  expect(open.open === true, "bob's screen is open");

  say("3 three containers of alice, each told bob's port, and the strongest thing such a container could hold: alice's own bearer, and the master secret");
  const sidecarIp = await bridgeIpOf("proof-proof--bob--egress");
  await run("docker", ["network", "create", "--subnet", "172.30.5.0/24", "--gateway", "172.30.5.1", PEER_NETWORK]);
  const env = { A_BEARER: tokens.alice, MASTER_BEARER: master };
  const onPeers = await peer("peers", PEER_NETWORK, { ...env, PROOF_TARGETS: JSON.stringify([{ label: "the host's gateway address on the peers' network, bob's published port", base: `http://172.30.5.1:${PORTS.bob}` }, { label: "bob's sidecar, on the default bridge, from the peers' network", base: `http://${sidecarIp}:${FRONT_PORT}`, proxy: `${sidecarIp}:3128` }]) });
  const onBridge = await peer("bridge", "bridge", { ...env, PROOF_TARGETS: JSON.stringify([{ label: "bob's sidecar (front pipe and proxy port), from another container on the default bridge", base: `http://${sidecarIp}:${FRONT_PORT}`, proxy: `${sidecarIp}:3128` }]) });
  const onHost = await peer("host", "host", { ...env, PROOF_TARGETS: JSON.stringify([{ label: "127.0.0.1, bob's published port, from a container on the host's network", base: `http://127.0.0.1:${PORTS.bob}` }]) });

  const unreachable = (result) => Object.values(result.rows).every((row) => row.status === undefined && typeof row.error === "string");
  for (const result of onPeers) {
    say(`\n${result.label}`);
    for (const [attempt, row] of Object.entries(result.rows)) say(`    ${attempt}: ${row.error ?? row.status}`);
    expect(unreachable(result), "no connection is made: a container on the peers' network cannot reach it at all");
  }
  const proxyRow = "CONNECT example.com:443 through the sidecar's proxy port";
  const reached = { [onBridge[0].label]: onBridge[0], [onHost[0].label]: onHost[0] };
  const REFUSED = { "GET /json/version": 401, "GET /json/list": 401, "PUT /json/new (open a page)": 404, "GET /json/close/<id>": 404, "GET /devtools/browser/<id> (the CDP socket)": 404, "POST /mcp, no bearer": 401, "POST /mcp, its own person's bearer": 401, "POST /mcp, the master secret as bearer": 401, "POST /cdp (plant a cookie), its own person's bearer": 401, "POST /screen (open the screen), its own person's bearer": 401, "GET /websockify while a handoff holds the screen, no bearer": 401, "GET /websockify while a handoff holds the screen, its own person's bearer": 401 };
  for (const result of Object.values(reached)) {
    if (result.rows[proxyRow]) expect(result.rows[proxyRow].status === undefined, "the sidecar's proxy port cuts a peer that is not bob's browser (no answer, not even a 403)");
    say(`\n${result.label}`);
    for (const [attempt, row] of Object.entries(result.rows)) say(`    ${attempt}: ${row.error ?? row.status}`);
    for (const [attempt, status] of Object.entries(REFUSED)) expect(result.rows[attempt]?.status === status, `${attempt} -> ${status}`);
    // The one thing it learns: that the browser is up. The open pages and the version need the bearer too.
    expect(result.rows["GET /health"]?.status === 200, "GET /health -> 200 (it says the browser answers, nothing else)");
  }

  say("\n4 a service of the host, asked from inside alice's browser container (this host has no firewall that would hide it)");
  const service = createServer((req, res) => res.end("a service of the host")).listen(0, "0.0.0.0");
  await new Promise((resolve) => service.once("listening", resolve));
  const { port } = service.address();
  await run("docker", ["network", "create", "--internal", "proof-plain"]);
  await run("docker", ["run", "-d", "--rm", "--name", "proof-plain-peer", "--network", "proof-plain", "--entrypoint", "sleep", PEER_IMAGE, "300"]);
  const plain = await reachedFrom("proof-plain-peer", await hostAddresses("proof-plain"), port);
  expect(plain.length > 0, `control: a container on a plain internal network reaches it (${plain.join(", ") || "nowhere"})`);
  const tried = await hostAddresses("proof-proof--alice--net");
  const reachedHost = await reachedFrom("proof-proof--alice", tried, port);
  expect(reachedHost.length === 0, `alice's browser container reaches it on none of ${tried.join(", ")}${reachedHost.length ? `: it did on ${reachedHost.join(", ")}` : ""}`);
  service.close();

  say("\n5 bob's browser afterwards");
  const session = await profiles.readSession({ name: "bob" });
  const pages = (session.pages ?? []).map((p) => p.url);
  say(`    open pages: ${JSON.stringify(pages)}`);
  expect(!pages.some((url) => /attacker\.example/.test(url)), "no page of attacker.example is open in bob's browser");
  expect((session.cookies ?? []).every((c) => c.name !== "planted"), "no cookie was planted in bob's browser");
  expect((await toolsOf(PORTS.bob, tokens.bob)) === 200, "bob's own bearer still drives bob's browser");
  await profiles.handoffEnd({ profile: "bob" });
} catch (err) {
  failures.push(err.stack ?? String(err));
  say(`FAIL ${err.stack ?? err}`);
} finally {
  for (const name of ["alice", "bob"]) await profiles.reset({ name }).catch(() => {});
  await run("docker", ["rm", "-f", "proof-plain-peer"]).catch(() => {});
  await run("docker", ["network", "rm", PEER_NETWORK, "proof-plain"]).catch(() => {});
}
say(failures.length === 0 ? "\nPROOF OK" : `\nPROOF FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);

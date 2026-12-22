// What address the head is told for a client, through the proxies an installation renders and the door in front of the head, run as they are by the real Caddy image.
// The head trusts one hop (`TRUST_PROXY` unset), so it reads the last entry of `X-Forwarded-For`: there has to be exactly one, the client's, on every way in.
//
// Everything shares one network namespace on a network of its own, as the services of an installation share the host's: a stand-in for the head on 3081, the door on 3080
// and the ingress. Skipped where there is no Docker engine to run it with.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import { renderCaddyfile } from "./caddy.mjs";
import { DEFAULT_IMAGES } from "./render-compose.mjs";
import { renderSwitchCaddyfile, HEAD_PORT } from "./update/head-switch.mjs";

const IMAGE = DEFAULT_IMAGES.VERA_PROXY_IMAGE;
const DOMAIN = "vera.example.test";
const run = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
const must = (...args) => {
  const r = run(...args);
  assert.equal(r.status, 0, `docker ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const available = run("image", "inspect", IMAGE).status === 0 || run("pull", "-q", IMAGE).status === 0;
const skip = available ? false : "no Docker engine with the proxy's image";

const id = `vera-client-address-${process.pid}-${randomInt(1e6)}`;
const subnet = `10.${randomInt(200, 250)}.${randomInt(0, 255)}`;
const [POD, BALANCER, CLIENT] = [`${subnet}.10`, `${subnet}.20`, `${subnet}.30`];
const dir = mkdtempSync(join(tmpdir(), "client-address-"));
const started = [];

function serve(name, caddyfile, network) {
  const file = join(dir, name);
  writeFileSync(file, caddyfile);
  chmodSync(file, 0o644);
  must("run", "-d", "--name", `${id}-${name}`, ...network, "-v", `${file}:/etc/caddy/Caddyfile:ro`, IMAGE);
  started.push(`${id}-${name}`);
}
const pod = () => ["--network", `container:${id}-head`];

/** What the head was sent as `X-Forwarded-For` by a request made with busybox `wget` from `from`: an address of the network, or `pod` for this machine itself. */
function seenFrom(from, url, headers = [], extra = []) {
  const wget = ["wget", "-qO-", "-T", "10", "--no-check-certificate", ...headers.flatMap((h) => ["--header", h]), url];
  return from === "pod"
    ? must("exec", `${id}-door`, ...wget)
    : must("run", "--rm", "--network", id, "--ip", from, ...extra, IMAGE, ...wget);
}

async function ready() {
  for (let i = 0; i < 50; i++) {
    if (run("exec", `${id}-door`, "wget", "-qO-", "-T", "2", "http://127.0.0.1:3080/").status === 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail("the door did not answer");
}

before(async () => {
  if (skip) return;
  must("network", "create", "--subnet", `${subnet}.0/24`, id);
  serve("head", `{\n\tadmin off\n}\n:${HEAD_PORT} {\n\trespond "{header.X-Forwarded-For}"\n}\n`, ["--network", id, "--ip", POD]);
  serve("door", renderSwitchCaddyfile({ port: HEAD_PORT }), pod());
  await ready();
});

after(() => {
  if (skip) return;
  for (const name of started.reverse()) run("rm", "-f", name);
  run("network", "rm", id);
  rmSync(dir, { recursive: true, force: true });
});

const forged = "X-Forwarded-For: 6.6.6.6, 7.7.7.7";

/** The ingress of `kind` in front of the door for the length of `ask`. */
async function behind(ingress, ask) {
  const name = `ingress-${ingress.kind}`;
  serve(name, renderCaddyfile({ domain: DOMAIN, servers: [], deploy: { ingress } }), pod());
  try {
    await new Promise((r) => setTimeout(r, 1500));
    ask();
  } finally {
    run("rm", "-f", `${id}-${name}`);
  }
}

// `acme` renders what `internal` does but for who signs the certificate, which needs a public name.
test("the project's own proxy: the head is told the address of whoever connected, whatever they claim", { skip }, () =>
  behind({ kind: "internal" }, () => {
    assert.equal(seenFrom(CLIENT, `https://${DOMAIN}/`, [forged], ["--add-host", `${DOMAIN}:${POD}`]), CLIENT);
  }));

test("behind a load balancer: the head is told the address the balancer saw, not the balancer's and not a forged one", { skip }, () =>
  behind({ kind: "private", address: POD, trustedProxies: [`${BALANCER}/32`] }, () => {
    assert.equal(seenFrom(BALANCER, `http://${POD}/`, ["X-Forwarded-For: 6.6.6.6, 198.51.100.9"]), "198.51.100.9");
  }));

test("a tunnel, or a proxy of the operator's on this machine: the last address of the list is the client's", { skip }, () => {
  assert.equal(seenFrom("pod", "http://127.0.0.1:3080/", ["X-Forwarded-For: 6.6.6.6, 198.51.100.9"]), "198.51.100.9");
});

test("a request that enters the door from this machine with no list is this machine's", { skip }, () => {
  assert.equal(seenFrom("pod", "http://127.0.0.1:3080/"), "127.0.0.1");
});

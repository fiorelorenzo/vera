// `veractl install`: the entry the bootstrap script runs inside the installer container. It parses the
// command line, asks for what is missing on a terminal, runs the install (`install.mjs`) with the real Docker, `git`
// and the head's HTTP API behind it, and prints what the person needs afterwards: where to sign in, the one-time
// password if one was generated, what to do about a certificate, and what is left to provide in Settings.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { INSTALL_USAGE, UsageError, answersFromOptions, askMissing, parseInstallArgs, requireComplete } from "./answers.mjs";
import { runInstall } from "./install.mjs";
import { withoutOwned } from "./render-compose.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const IMAGE_REPO = join(HERE, "..", "..");

/** `exec` with the real process: stdin from `input`, output captured (or passed through for a long build). `onLine` also gets each line as it is written. */
export function realExec(cmd, args, { input, env, cwd, inherit, onLine } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: withoutOwned(env ? { ...process.env, ...env } : process.env), stdio: inherit ? ["ignore", "inherit", "inherit"] : ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const lines = (stream) => {
      if (!onLine || !stream) return;
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (d) => {
        const parts = (rest + d).split("\n");
        rest = parts.pop();
        for (const line of parts) onLine(line);
      });
      stream.on("end", () => { if (rest) onLine(rest); });
    };
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    lines(child.stdout);
    lines(child.stderr);
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    // A command that never reads its stdin (git) may exit before the write lands: that is not an error of ours.
    if (!inherit) { child.stdin.on("error", () => {}); child.stdin.end(input ?? ""); }
  });
}

/** A prompt that does not echo what is typed when `secret` is set. */
function makeAsk() {
  const muted = { on: false };
  const out = new Writable({ write(chunk, enc, cb) { if (!muted.on) process.stdout.write(chunk, enc); cb(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: process.stdin.isTTY === true });
  const ask = (question, { secret } = {}) => new Promise((resolve) => {
    process.stdout.write(`${question} `);
    muted.on = secret === true;
    rl.question("", (answer) => { muted.on = false; if (secret) process.stdout.write("\n"); resolve(answer); });
  });
  return { ask, close: () => rl.close() };
}

/**
 * @param {string[]} argv - the arguments after `install`.
 * @param {{ runUp: Function, runRender: Function, env?: NodeJS.ProcessEnv, log?: (line: string) => void }} deps
 * @returns {Promise<number>} the exit code.
 */
export async function runInstallCommand(argv, { runUp, runRender, env = process.env, log = console.log }) {
  let parsed;
  let opts;
  try {
    const args = parseInstallArgs(argv, env);
    opts = args.opts;
    if (opts.help) { log(INSTALL_USAGE); return 0; }
    parsed = answersFromOptions(args, env, (path) => readFileSync(path, "utf8"));
    if (parsed.missing.length && !opts.yes && process.stdin.isTTY) {
      const prompt = makeAsk();
      try { await askMissing(parsed, prompt.ask); } finally { prompt.close(); }
      parsed.missing = [];
    }
    requireComplete(parsed);
  } catch (err) {
    if (err instanceof UsageError) { console.error(err.message); return 2; }
    throw err;
  }

  const io = {
    log,
    exec: realExec,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const result = await runInstall({
    parsed,
    opts: { root: opts.root, dryRun: opts.dryRun, skipUp: opts.skipUp, env, imageRepo: IMAGE_REPO, nodeBin: process.execPath, runUp, runRender },
    io,
  });
  if (opts.dryRun) return 0;
  summarize(result, parsed, log);
  return 0;
}

function summarize(result, parsed, log) {
  log("");
  log("Done.");
  if (result.url && result.signIn) {
    log(`  Open ${result.url}, choose the sign-in button and sign in through the provider as ${result.signIn.owner} (the owner).`);
    log(`  Then run \`veractl auth bind-owner --tenant ${result.tenantId}\`: it makes the owner an administrator of the head and records them in the tenant (\`veractl up\` does the same each time).`);
    log(`  The OAuth client at the provider must list this redirect address: ${result.url}/oauth/openid/callback`);
  } else if (result.url) log(`  Open ${result.url} and sign in as ${parsed.admin.email}.`);
  if (result.adminPassword) {
    log(`  The admin's password was generated: ${result.adminPassword}`);
    log(`  It is also in ${join(result.layout.credentialDir, "librechat-login")} (readable by the install user only). Change it from the head's account menu.`);
  }
  if (result.caCert) log(`  The certificate is signed by the proxy's own authority. To trust it on a client: ${result.caCert}`);
  if (result.unset.length) log(`  Still to provide in Settings: ${result.unset.join(", ")}.`);
  if (result.preflight.length) {
    log("  The host preflight warned of:");
    for (const warning of result.preflight) log(`    - ${warning}`);
  }
  log(`  Files: ${result.layout.root} (tenant ${result.layout.tenantDir}, credentials ${result.layout.credentialDir}).`);
  log("  Firewall: only ports 80 and 443 need to be reachable from outside (docs/self-host/install.md).");
}

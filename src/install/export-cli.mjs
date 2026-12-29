// `veractl export`: the whole installation, or one person whose access ended, written to a folder of this machine in open formats. It holds private chats
// and memory, which whoever operates the machine can already read; the app has no way to ask for it. The work is the head's (`config/tenant-export.js`);
// this command takes the archive out, keeps it readable to nobody else (0600) and, when asked, encrypts it so that `openssl` alone opens it.
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, rmSync } from "node:fs";
import { chmod, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { UsageError } from "./backup-cli.mjs";
import { realExec } from "./cli.mjs";
import { HEAD_CONTAINER } from "./update/head-switch.mjs";

export const PASSPHRASE_ENV = "VERA_EXPORT_PASSPHRASE";
const ITERATIONS = 600_000;

export const EXPORT_USAGE = `usage: veractl export --out <dir> [--person <address>] [--encrypt | --passphrase-file <file>]

Writes the export of the whole installation, or of one account whose access ended (--person), as a zip in <dir>, readable by its owner alone.
It holds every person's private chats and memory, and no password or key. --encrypt takes the passphrase from ${PASSPHRASE_ENV}; the file then opens with
  openssl enc -d -aes-256-cbc -pbkdf2 -iter ${ITERATIONS} -md sha256 -in <file>.enc -out <file>`;

/** `from` encrypted into `to` as `openssl enc -aes-256-cbc -pbkdf2` reads it. It hides the content; it does not prove that nobody changed it. */
export async function encryptFile(from, to, passphrase) {
  const salt = randomBytes(8);
  const made = pbkdf2Sync(passphrase, salt, ITERATIONS, 48, "sha256");
  const cipher = createCipheriv("aes-256-cbc", made.subarray(0, 32), made.subarray(32));
  const out = createWriteStream(to, { mode: 0o600 });
  out.write(Buffer.concat([Buffer.from("Salted__"), salt]));
  await pipeline(createReadStream(from), cipher, out);
}

/** Runs `fn` with `files` removed however it ends, an interrupt included: a half-written copy of private data is left nowhere. */
async function removing(files, exit, fn) {
  const remove = () => files.forEach((file) => rmSync(file, { force: true }));
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  const handlers = Object.entries(signals).map(([signal, code]) => [signal, () => (remove(), exit(code))]);
  for (const [signal, handler] of handlers) process.once(signal, handler);
  try {
    return await fn();
  } finally {
    remove();
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
}

const headRun = async (exec, args) => {
  const run = await exec("docker", ["exec", HEAD_CONTAINER, "node", "config/tenant-export.js", ...args], {});
  const line = run.stdout.split("\n").findLast((each) => each.startsWith("VERA_RESULT "));
  if (!line) throw new Error((run.stderr || run.stdout).trim().split("\n").slice(-3).join(" ") || "the head did not answer: is it running, and on a release with this command?");
  return JSON.parse(line.slice("VERA_RESULT ".length));
};

/**
 * @param {string[]} argv - the arguments after `export`.
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, exec?: typeof realExec, now?: () => Date, exit?: (code: number) => void }} [deps]
 */
export async function runExportCommand(argv, { env = process.env, log = console.log, exec = realExec, now = () => new Date(), exit = (code) => process.exit(code) } = {}) {
  try {
    const { values } = parseArgs({ args: argv, options: { person: { type: "string" }, out: { type: "string" }, encrypt: { type: "boolean" }, "passphrase-file": { type: "string" }, root: { type: "string" }, help: { type: "boolean" } } });
    if (values.help) {
      log(EXPORT_USAGE);
      return 0;
    }
    if (!values.out) throw new UsageError("--out <dir> says where it is written");
    let passphrase = null;
    if (values.encrypt || values["passphrase-file"]) {
      passphrase = values["passphrase-file"] ? readFileSync(values["passphrase-file"], "utf8").replace(/\r?\n$/, "") : env[PASSPHRASE_ENV];
      if (!passphrase || passphrase.length < 8) throw new UsageError(`a passphrase of at least 8 characters, from --passphrase-file or ${PASSPHRASE_ENV}`);
    }
    const out = resolve(values.out);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    log("preparing the export: the head works, which can take a while");
    const made = await headRun(exec, values.person ? ["--person", values.person] : []);
    const name = `vera-${values.person ? "person" : "installation"}-${now().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
    const final = join(out, passphrase ? `${name}.enc` : name);
    const taken = join(out, `${name}.part`);
    const sealed = `${final}.part`;
    /* Both are named apart from the finished file, which appears only whole. */
    await removing(passphrase ? [taken, sealed] : [taken], exit, async () => {
      await exec("docker", ["cp", `${HEAD_CONTAINER}:${made.file}`, taken], {});
      await chmod(taken, 0o600);
      if (passphrase) await encryptFile(taken, sealed, passphrase);
      await rename(passphrase ? sealed : taken, final);
    });
    await headRun(exec, ["--drop", made.ref]);
    log(`written: ${final}`);
    if (made.skipped) log(`${made.skipped} files did not fit under the export's limits; index.html names them`);
    log("it holds private chats and memory: keep it as such, and remove it when you are done");
    return 0;
  } catch (error) {
    if (error instanceof UsageError || error?.code?.startsWith?.("ERR_PARSE_ARGS")) {
      console.error(`${error.message}\n${EXPORT_USAGE}`);
      return 2;
    }
    console.error(`export: ${error.message}`);
    return 1;
  }
}

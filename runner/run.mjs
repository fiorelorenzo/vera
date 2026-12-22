// Starts a run's omp: prepares the checkout, writes what the run is allowed, and reads it all back before anything is prompted. What omp says it runs with must be what was
// asked, or the run is refused: omp replaces a value it does not accept with its default without a word (an unknown approval mode reads back as `yolo`), and a repository
// is configuration omp reads by itself.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { GATE_COMMAND, GATE_ENV, realPath } from "./gate.mjs";
import { launchSpec, mergeSettings } from "./launch.mjs";
import { PINNED_TOOLS, runSettings, watchdogYml } from "./policy.mjs";
import { RunRefused } from "./refused.mjs";
import { OmpRpcClient } from "./rpc.mjs";
import { modelProblems, parseSchema, schemaProblems, splitSelector } from "./schema.mjs";

const GATE = fileURLToPath(new URL("./gate.mjs", import.meta.url));

export { RunRefused };

/** git on the machine, for a run that is not in a container. */
const hostGit = (args, { cwd }) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Files of a repository that omp reads with no setting to stop it, at any depth. */
const HIDDEN = [".omp/", "WATCHDOG.yml", "WATCHDOG.yaml", "WATCHDOG.md"];

/**
 * Keeps those files out of the checkout with git's sparse checkout: they are not deleted (git sees a clean tree and a commit carries them unchanged), they are only not on
 * the disk. The gate refuses to create them while the run lasts. A copy git does not track is a reason to refuse the run.
 */
export function hideHarnessFiles(worktree, git = hostGit) {
  git(["sparse-checkout", "set", "--no-cone", "/*", ...HIDDEN.map((path) => `!${path}`)], { cwd: worktree });
  const left = HIDDEN.map((path) => path.replace(/\/$/, "")).filter((path) => existsSync(join(worktree, path)));
  if (left.length) throw new RunRefused(left.map((path) => `${path} is in the worktree and git does not track it`));
}

/** A repository's instruction files. omp's own reading of them is off: it expands every `@path` in them into a file's content with no tool call, wherever that leads. */
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];
/** An import: `@path` at the start of a line or after a blank, and the punctuation that is not part of the path. */
const IMPORT = /(?:^|[ \t])@([./A-Za-z0-9_-](?:\\ |[^\s])*)/gm;
const IMPORT_TAIL = /[.,;:!?)\]}"']+$/;
/** What is loaded at most. The text is one argument of omp's command line, which Linux caps at 128 KiB. */
export const INSTRUCTIONS_LIMIT = 96 * 1024;

/** A file's text, decoded by the byte order mark it starts with (UTF-8 otherwise), without the NUL bytes no argument can hold. */
function decode(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes).replaceAll("\0", "");
}

/**
 * The repository's instructions as the text a run appends to its omp's system prompt, `""` when it has none: the root `AGENTS.md` and `CLAUDE.md`, the files they import
 * and the names of the folders' own instructions. Only a regular file inside the worktree and outside its `.git` (which may hold a token), links followed, is read; an
 * import that leads anywhere else stays the words it is. omp takes the text as it is, `@` and all (`hostile-repo.test.mjs`).
 */
export function repositoryInstructions(worktree, git = hostGit) {
  const root = realPath(worktree);
  const sections = [];
  const tooLarge = [];
  const read = new Set();
  let size = 0;
  // The imports of a file join the queue while it is walked.
  const queue = INSTRUCTION_FILES.map((name) => join(root, name));
  for (const path of queue) {
    const real = realPath(path);
    if (!real.startsWith(`${root}${sep}`) || relative(root, real).split(sep).includes(".git") || read.has(real)) continue;
    const stat = statSync(real, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    read.add(real);
    const text = stat.size > INSTRUCTIONS_LIMIT ? null : decode(readFileSync(real)).trim();
    // The heading counts with the text: thousands of tiny imports are otherwise past the limit of the command line.
    const section = text === null ? null : `## ${relative(root, real)}\n\n${text}`;
    if (section === null || size + Buffer.byteLength(section) + 2 > INSTRUCTIONS_LIMIT) {
      tooLarge.push(relative(root, real));
      continue;
    }
    size += Buffer.byteLength(section) + 2;
    sections.push(section);
    for (const [, written] of text.matchAll(IMPORT)) queue.push(resolve(dirname(path), written.replace(IMPORT_TAIL, "").replaceAll("\\ ", " ")));
  }
  const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...INSTRUCTION_FILES.map((name) => `:(glob)**/${name}`)], { cwd: worktree });
  // A file kept out of the checkout (`hideHarnessFiles`) is listed by git and is not there.
  const nested = listed.split("\0").filter((file) => file.includes("/") && existsSync(join(worktree, file)) && !read.has(realPath(join(root, file))));
  const notes = [
    ...(tooLarge.length ? [`Too large to be here, read them before you work: ${tooLarge.join(", ").slice(0, 8192)}.`] : []),
    ...(nested.length ? [`Folders with instructions of their own, read them before you work in one: ${nested.join(", ").slice(0, 8192)}.`] : []),
  ];
  if (!sections.length && !notes.length) return "";
  return ["# The repository's instructions", "Its AGENTS.md and CLAUDE.md and the files they import with `@path`: the rules of this project.", ...sections, ...notes].join("\n\n");
}

/** One `omp` command of the pinned binary with the run's environment, in `cwd`, under the run's overlay unless told otherwise. */
async function ask(spec, args, cwd, { overlay = true, container } = {}) {
  const one = { command: spec.command, args, cwd, env: { ...spec.env, ...(overlay ? { PI_CONFIG_FILES: spec.overlay } : {}) } };
  const run = container ? container.command(one, { interactive: false }) : one;
  try {
    const { stdout } = await promisify(execFile)(run.command, run.args, { cwd: run.cwd, env: run.env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
    return stdout;
  } finally {
    await run.cleanup?.();
  }
}

/** Every setting omp would run with in `cwd`, as `omp config list` reads it: the project layer of `cwd`, then the run's overlay. */
async function effectiveSettings(spec, cwd, container) {
  return JSON.parse(await ask(spec, ["config", "list", "--json"], cwd, { container }));
}

/** `null` in an overlay unsets an entry, which is the same as its absence. */
const unset = (value) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null)) : value ?? undefined);

/** The dotted settings of the nested overlay, and the keys omp has no setting for. */
function* asked(settings, known, prefix = "") {
  for (const [key, value] of Object.entries(settings)) {
    const id = `${prefix}${key}`;
    if (id in known) yield [id, value];
    else if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) yield* asked(value, known, `${id}.`);
    else yield [id, value];
  }
}

/**
 * The worktree as the run's omp sees it. `omp config list` has no `--cwd`: started inside a repository it loads that repository's `.env`, which the run's process, started
 * elsewhere, does not. So it is read in a directory that links to every entry of the worktree but those files.
 */
function mirrorWithoutEnvFiles(worktree, scratch) {
  const mirror = mkdtempSync(join(scratch, "vera-run-mirror-"));
  for (const name of readdirSync(worktree)) if (!/^\.env(\.|$)/.test(name)) symlinkSync(join(worktree, name), join(mirror, name));
  return mirror;
}

/** Throws unless the pinned omp has every setting of the overlay and takes its value, and can use the model of every role. */
export async function checkSchema(spec, container) {
  const empty = mkdtempSync(join(container?.tmpDir ?? tmpdir(), "vera-run-schema-"));
  try {
    const [text, models] = await Promise.all([ask(spec, ["config", "list"], empty, { overlay: false, container }), ask(spec, ["models", "--json"], empty, { container })]);
    const schema = parseSchema(text);
    const known = Object.fromEntries([...schema.keys()].map((key) => [key, true]));
    const problems = [...schemaProblems(asked(spec.settings, known), schema), ...modelProblems(spec.settings.modelRoles ?? {}, JSON.parse(models).models)];
    if (problems.length) throw new RunRefused(problems);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

/**
 * Throws unless every setting of the overlay is what omp reads, and nothing of the worktree changes any of omp's settings: what the worktree reads must be what an empty
 * directory reads.
 */
export async function checkSettings(spec, container) {
  const scratch = container?.tmpDir ?? tmpdir();
  const empty = mkdtempSync(join(scratch, "vera-run-empty-"));
  const mirror = mirrorWithoutEnvFiles(spec.worktree, scratch);
  try {
    const [pinned, here] = await Promise.all([effectiveSettings(spec, empty, container), effectiveSettings(spec, mirror, container)]);
    const differences = [];
    for (const [id, value] of asked(spec.settings, pinned)) {
      if (!(id in pinned)) differences.push(`omp has no setting ${id}`);
      else if (!isDeepStrictEqual(unset(pinned[id].value), unset(value))) differences.push(`${id} is ${JSON.stringify(pinned[id].value)}, asked ${JSON.stringify(value)}`);
    }
    for (const id of Object.keys(here)) {
      if (!isDeepStrictEqual(unset(here[id].value), unset(pinned[id]?.value))) differences.push(`the repository changes ${id}`);
    }
    if (differences.length) throw new RunRefused(differences);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    // Links: removing the mirror removes nothing of the worktree.
    rmSync(mirror, { recursive: true, force: true });
  }
}

/** What the started process says about itself against what was asked. */
function stateDifferences(state, commands, { model, reviewers, hostTools }) {
  const differences = [];
  const running = `${state.model?.provider}/${state.model?.id}`;
  // A thinking level asked with the model is not part of its name.
  if (splitSelector(model, new Set([running])).model !== running) differences.push(`the model is ${running}, asked ${model}`);
  const tools = (state.dumpTools ?? []).map((tool) => tool.name ?? tool).sort();
  const wanted = [...PINNED_TOOLS, ...hostTools.map((tool) => tool.name)].sort();
  if (!isDeepStrictEqual(tools, wanted)) differences.push(`the tools are ${tools.join(", ")}, asked ${wanted.join(", ")}`);
  const advisors = (state.advisors ?? []).map((advisor) => advisor.name).sort();
  const names = reviewers.map((reviewer) => reviewer.name).sort();
  if (state.advisorEnabled !== names.length > 0 || !isDeepStrictEqual(advisors, names)) differences.push(`the reviewers are ${advisors.join(", ") || "none"}, asked ${names.join(", ") || "none"}`);
  if (!commands.includes(GATE_COMMAND)) differences.push("the gate is not loaded");
  return differences;
}

/**
 * A run's omp, started, its session open, ready for the first prompt: `{ client, session, spec }`.
 *
 *   binary, runDir, nativesDir, maxCostUsd, env   as `launchSpec` takes them
 *   worktree, branch                              the card's checkout (a git worktree) and its own branch
 *   sessionId                                     the run's session; the same id with the same `runDir` continues it
 *   models, modelsYml, approvalMode, reviewers, advisorModel   see `policy.mjs`
 *   modelKeys                                     the model keys by the name `modelsYml` gives as `apiKey`: each is written into the run's own `models.yml`, so that it is in
 *                                                 no environment, omp's or its shell's. A known limit: a command the gate cannot read can still reach that file
 *                                                 (`find / -name models.yml -exec cat {} +`), which the key being the run's own, revocable token bounds
 *   mcpServers                                    the run's MCP servers (`mcp.json` entries); the repository's are never among them
 *   hostTools                                     tools the runner executes (`rpc.mjs`, `setHostTools`)
 *   settings                                      further settings, from `compile.mjs`
 *   gate                                          the gate's path as omp sees it (in an image, where the image puts it)
 *   prepare                                       what keeps the repository's harness files out of the checkout
 *   container                                     the run's container (`container.mjs`): omp and every git of the checkout run in it, `binary` and `gate`
 *                                                 are the image's. Without one they run on the machine.
 */
export async function startRun({ container, binary = container?.binary, runDir, worktree, branch, sessionId, models, modelsYml, modelKeys = {}, approvalMode, reviewers = [], advisorModel, mcpServers = {}, hostTools = [], settings = {}, maxCostUsd, nativesDir, env = {}, gate = container?.gate ?? GATE, prepare }) {
  const agentDir = join(runDir, "home", ".omp", "agent");
  if (container) {
    // Nothing of an earlier start is left running, and nothing it planted stands where the runner writes.
    await container.reap();
    container.unlinkPlanted([...["mcp.json", "WATCHDOG.yml", "models.yml"].map((file) => join(agentDir, file)), ...["sessions", "launch", "overlay.yml", "tmp"].map((path) => join(runDir, path))]);
    mkdirSync(container.tmpDir, { recursive: true });
  }
  const git = container?.git ?? hostGit;
  if (prepare) prepare(worktree);
  else hideHarnessFiles(worktree, git);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "mcp.json"), `${JSON.stringify({ mcpServers }, null, 2)}\n`);
  if (reviewers.length) writeFileSync(join(agentDir, "WATCHDOG.yml"), watchdogYml(reviewers));
  else rmSync(join(agentDir, "WATCHDOG.yml"), { force: true });
  const names = Object.keys(mcpServers);
  const spec = launchSpec({
    binary,
    runDir,
    worktree,
    model: models.default,
    modelsYml: Object.entries(modelKeys).reduce((yml, [name, key]) => yml.replaceAll(`apiKey: ${name}\n`, () => `apiKey: ${JSON.stringify(key)}\n`), modelsYml),
    appendSystemPrompt: repositoryInstructions(worktree, git),
    maxCostUsd,
    nativesDir,
    env: container ? { TMPDIR: container.tmpDir, ...env } : env,
    // Vera's own settings win: `compile.mjs` refuses one that names them.
    settings: mergeSettings(settings, runSettings({ models, approvalMode, reviewers, advisorModel })),
    args: [
      "--approval-mode", approvalMode ?? "yolo",
      "--no-extensions", "-e", gate,
      // No server of a name nobody gave is loaded, whatever source it comes from.
      "--only-mcp", names.length ? names.join(",") : "vera-none",
    ],
  });
  spec.env[GATE_ENV] = JSON.stringify({ worktree, branch, home: spec.home, protected: [agentDir, spec.sessionDir, spec.overlay] });
  await checkSchema(spec, container);
  await checkSettings(spec, container);
  const client = new OmpRpcClient(container ? container.command(spec) : spec);
  try {
    await client.start();
    const session = await client.openSession(spec.sessionDir, sessionId);
    await client.setEventFilter();
    await client.setHostTools(hostTools);
    const differences = stateDifferences(await client.getState(), await client.getCommandNames(), { model: models.default, reviewers, hostTools });
    if (differences.length) throw new RunRefused(differences);
    return { client, session, spec };
  } catch (error) {
    await client.close();
    throw error;
  }
}

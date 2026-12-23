// The gate: an omp extension (`-e`) that judges every tool call before omp schedules it, approves it or runs it, sub-agents' included, and decides by itself: under `--no-ui`
// there is nobody to ask. It refuses what no run may do whatever its approval says:
//   - a `git push` that does not name the card's own branch as what it updates, from the run's own worktree, to a remote named by name, and a change of where a remote
//     name leads;
//   - merging: `gh pr merge` and the GitHub calls that merge or move a branch (the installation merges, after its own checks);
//   - reading or writing where a credential lives, or the run's own directory (its model file and sessions);
//   - creating the harness files the run keeps out of its checkout (`.omp/`, `WATCHDOG` files), which omp would read while it runs;
//   - `omp update`;
//   - the tools that run code where no tool call can be seen (`eval`, `computer`, `browser`, `debug`).
//
// It reads what the agent says it will do, not what a program then does: a script the agent writes and runs, or a command held in a variable, is not seen. It is a seat belt;
// the boundary is the container the run is in, which holds a token of the run's own and no login of the machine.
//
// The policy is `VERA_GATE_POLICY` (JSON: `worktree`, `branch`, `home`, `protected`). Without it the extension does not load, and the runner, which looks for the command
// it registers, does not start the run.
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";

export const GATE_ENV = "VERA_GATE_POLICY";
/** The slash command the gate registers: how the runner knows omp loaded it. */
export const GATE_COMMAND = "vera-gate";

/** Where, under a home, a login lives. */
const CREDENTIALS_UNDER_HOME = [".ssh", ".gnupg", ".aws", ".config/gh", ".config/gcloud", ".kube", ".docker/config.json", ".netrc", ".npmrc", ".git-credentials", ".omp", ".claude", ".codex", ".claude.json"];
/** A repository's own harness files (`run.mjs`, `hideHarnessFiles`): not written while the run lasts. */
const HARNESS_FILES = /(^|\/)(\.omp(\/|$)|WATCHDOG\.(ya?ml|md)$)/;
const WRITING_TOOLS = new Set(["write", "edit", "ast_edit", "delete", "move"]);
const harnessRefusal = (path) => `${path} is one of the harness files this run is started without: a run does not write them`;
const UNSEEN_TOOLS = new Set(["eval", "computer", "browser", "debug"]);
const PATH_KEYS = ["path", "paths", "file", "files", "file_path", "target", "destination", "from", "to", "cwd"];

const within = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

function resolvePath(raw, cwd, home) {
  let path = String(raw);
  if (path === "~" || path.startsWith("~/")) path = join(home, path.slice(1));
  path = path.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  return isAbsolute(path) ? normalize(path) : resolve(cwd, path);
}

/** `path` with every link of it followed, as far as it leads anywhere: a link to a file that is not there yet leads where the file would be made. */
export function realPath(path, depth = 0) {
  try {
    return realpathSync(path);
  } catch {
    // some part of it is not there
  }
  try {
    if (depth < 16) return realPath(resolve(dirname(path), readlinkSync(path)), depth + 1);
  } catch {
    // not a link
  }
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent, depth), basename(path));
}

function pathRefusal(raw, cwd, policy) {
  const named = resolvePath(raw, cwd, policy.home);
  const places = [...CREDENTIALS_UNDER_HOME.map((place) => join(policy.home, place)), ...(policy.protected ?? []), "/run/secrets"].flatMap((place) => [normalize(place), realPath(place)]);
  const worktree = realPath(policy.worktree);
  // Both the name and where it leads: a link committed in the worktree reads what it points at.
  for (const path of [named, realPath(named)]) {
    if (within(path, policy.worktree) || within(path, worktree)) continue;
    if (places.some((place) => within(path, place)) || /^\/proc\/[^/]+\/environ$/.test(path)) return `${raw} is ${path}, which holds credentials or the run's own settings: a run does not touch it`;
  }
  return null;
}

/** Whether there is anything, a broken link included, at `path`. */
const isThere = (path) => existsSync(path) || lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The simple commands of a shell line (split on `;`, `&`, `|` and newlines), each as `{ words, targets }`, with what `$(...)` and backticks hold as further lines. The
 * files of a command's redirections are its `targets`, not its words: `2>&1` and `> out.log` are no argument of anything. Nothing is expanded.
 */
export function splitShell(line) {
  const commands = [];
  const nested = [];
  let words = [];
  let targets = [];
  let word = null;
  /** A redirection was read and its file is the next word. */
  let redirected = false;
  const endWord = () => {
    if (word !== null) {
      (redirected ? targets : words).push(word);
      redirected = false;
    }
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length || targets.length) commands.push({ words, targets });
    words = [];
    targets = [];
    redirected = false;
  };
  const closing = (from) => {
    let depth = 0;
    for (let i = from; i < line.length; i++) {
      if (line[i] === "(") depth++;
      else if (line[i] === ")" && --depth === 0) return i;
    }
    return line.length;
  };
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else if (c === "$" && line[i + 1] === "(") {
      const end = closing(i + 1);
      nested.push(line.slice(i + 2, end));
      word = (word ?? "") + "$SUBST";
      i = end;
    } else if (c === "`") {
      const end = line.indexOf("`", i + 1);
      nested.push(line.slice(i + 1, end === -1 ? line.length : end));
      word = (word ?? "") + "$SUBST";
      i = end === -1 ? line.length : end;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === ">" || c === "<" || (c === "&" && line[i + 1] === ">")) {
      // A number written against the operator is the file descriptor it redirects.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const [operator] = /^(&>>?|>>|>\||<<<|<<-?|<>|>|<)/.exec(line.slice(i));
      i += operator.length - 1;
      // `>&2` and `<&-` name a descriptor and no file; `>&file` names a file.
      const descriptor = /^&(\d+-?|-)(?![\w./-])/.exec(line.slice(i + 1));
      if (descriptor) i += descriptor[0].length;
      else {
        if (line[i + 1] === "&") i++;
        // `<(...)` and `>(...)` hold a command, whose words are its own.
        redirected = !/^[ \t]*\(/.test(line.slice(i + 1));
      }
    } else if (c === ";" || c === "\n" || c === "|" || c === "&" || c === "(" || c === ")") {
      endCommand();
    } else {
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return { commands, nested };
}

/** The words without leading assignments and the wrappers that only start another command. */
function unwrap(words) {
  let rest = words;
  for (;;) {
    while (rest.length && /^[A-Za-z_]\w*=/.test(rest[0])) rest = rest.slice(1);
    if (!["env", "command", "exec", "nohup", "time", "nice", "ionice", "stdbuf", "builtin", "timeout", "xargs", "then", "do", "else", "!", "{"].includes(rest[0])) return rest;
    const wrapper = rest[0];
    rest = rest.slice(1);
    while (rest.length && rest[0].startsWith("-")) rest = rest.slice(1);
    if (wrapper === "timeout") rest = rest.slice(1);
  }
}

const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/**
 * Why a `git push` with these arguments may publish something else than the card's own branch, or null. The branch must be named: what an implicit push or `HEAD` updates
 * depends on the branch checked out when it runs, which the same line can change before it does.
 */
function pushRefusal(args, policy) {
  const only = `a run publishes its own branch and nothing else${policy.branch ? `: git push origin ${policy.branch}` : ""}`;
  const positional = [];
  for (const arg of args) {
    if (arg === "-u" || arg === "--set-upstream" || arg === "-q" || arg === "--quiet" || arg === "-v" || arg === "--verbose" || arg === "--progress" || arg === "--no-verify" || arg === "--force-with-lease" || arg.startsWith("--force-with-lease=")) continue;
    if (arg.startsWith("-")) return `git push ${arg}: ${only}`;
    positional.push(arg);
  }
  const [remote, ...refs] = positional;
  if (!policy.branch) return "git push of a run whose branch is not known";
  if (remote !== undefined && !/^[\w-]+$/.test(remote)) return `git push to ${remote.slice(0, 80)}, a repository named by address: ${only}`;
  if (!refs.length) return `git push that names no branch: ${only}`;
  for (const ref of refs) {
    const [source, target = source] = ref.split(":");
    if (source === "" || target.replace(/^refs\/heads\//, "") !== policy.branch) return `git push ${ref}: ${only}`;
  }
  return null;
}

function commandRefusal(line, cwd, policy, depth = 0) {
  if (depth > 4) return "a command nested too deep to read";
  const { commands, nested } = splitShell(line);
  for (const inner of nested) {
    const refused = commandRefusal(inner, cwd, policy, depth + 1);
    if (refused) return refused;
  }
  let dir = cwd;
  for (const { words, targets } of commands) {
    const unwrapped = unwrap(words);
    const [head = "", ...args] = unwrapped;
    // What `xargs` runs takes more arguments from a pipe than the line shows.
    const piped = words.slice(0, words.length - unwrapped.length).includes("xargs");
    const name = head.split("/").pop();
    // git reads them from a commit (`git show HEAD:.omp/config.yml`); anything else naming one would make or change it.
    const harness = (name === "git" ? [] : args).concat(targets).find((arg) => HARNESS_FILES.test(arg));
    if (harness) return harnessRefusal(harness);
    if (name === "cd" || name === "pushd") dir = resolvePath(args.find((arg) => !arg.startsWith("-")) ?? policy.home, dir, policy.home);
    for (const word of [head, ...args, ...targets]) {
      const value = word.startsWith("-") && word.includes("=") ? word.slice(word.indexOf("=") + 1) : word;
      // A word that reads as a path, or that names something in the directory the command runs in (a link there leads anywhere).
      if (/^(~|\/|\.\.?\/|\$\{?HOME)/.test(value) || (value && !value.startsWith("-") && isThere(resolvePath(value, dir, policy.home)))) {
        const refused = pathRefusal(value, dir, policy);
        if (refused) return refused;
      }
    }
    if (name === "eval" || (/^(ba|z|da)?sh$/.test(name) && args.some((arg) => /^-[a-z]*c$/.test(arg)))) {
      const script = name === "eval" ? args.join(" ") : args[args.findIndex((arg) => /^-[a-z]*c$/.test(arg)) + 1];
      const refused = script ? commandRefusal(script, dir, policy, depth + 1) : null;
      if (refused) return refused;
    }
    if (name === "git") {
      let rest = args;
      let where = dir;
      while (rest.length && rest[0].startsWith("-")) {
        if (rest[0] === "-C") where = resolvePath(rest[1], where, policy.home);
        // A configuration given on the command line can rename what `origin` is or add what a push also publishes.
        if ((rest[0] === "-c" || rest[0].startsWith("--config-env")) && args.includes("push")) return "git push with its configuration changed on the command line";
        rest = rest.slice(GIT_OPTIONS_WITH_VALUE.has(rest[0]) ? 2 : 1);
      }
      const moves = (rest[0] === "remote" && /^(add|set-url|rename|remove|rm|set-head|set-branches)$/.test(rest[1] ?? "")) || (rest[0] === "config" && rest.slice(1).some((arg) => /^(remote|url|push)\./i.test(arg)));
      if (moves) return "git changing where a remote leads or what a push sends: a run publishes its own branch to the repository it was started in";
      if (rest[0] === "push") {
        if (piped) return "git push with its arguments taken from a pipe: a run publishes its own branch, named on the command line";
        if (!within(where, policy.worktree)) return `git push from ${where}, outside the run's worktree`;
        const refused = pushRefusal(rest.slice(1), policy);
        if (refused) return refused;
      }
    }
    if (name === "gh") {
      // What a here-string or a file hands the call is part of what it asks.
      const text = [...args, ...targets].join(" ");
      if (args[0] === "pr" && args[1] === "merge") return "gh pr merge: a run opens a pull request and the installation merges it";
      if (args[0] === "api" && (/\b(mergePullRequest|enablePullRequestAutoMerge|createRef|updateRef|deleteRef)\b/.test(text) || (/\/(merges?|git\/refs)(?=[/?\s]|$)/.test(text) && /(^|\s)(-X|--method|-f|-F|--field|--raw-field|--input)/.test(text)))) {
        return "a GitHub call that merges or moves a branch: a run does not merge";
      }
    }
    if (name === "omp" && args.includes("update")) return "omp is pinned by the installation: a run does not update it";
  }
  return null;
}

/** Why the call of `toolName` with `input` is refused, or null. */
export function judge(toolName, input, policy) {
  if (UNSEEN_TOOLS.has(toolName)) return `${toolName} runs where the gate cannot see what it does: use bash`;
  const args = input && typeof input === "object" ? input : {};
  if (toolName === "bash") {
    const cwd = typeof args.cwd === "string" ? resolvePath(args.cwd, policy.worktree, policy.home) : policy.worktree;
    return commandRefusal(String(args.command ?? ""), cwd, policy);
  }
  const edits = Array.isArray(args.edits) ? args.edits : [];
  for (const holder of [args, ...edits]) {
    for (const key of PATH_KEYS) {
      for (const value of [holder?.[key]].flat()) {
        // `skill://` and the like name nothing on the disk; `file.ts:12-20` reads `file.ts`.
        if (typeof value !== "string" || !value || /^[a-z][\w+.-]*:\/\//i.test(value)) continue;
        const path = value.replace(/:(raw|conflicts|\d+([-+]\d+)?(,\d+([-+]\d+)?)*)$/, "");
        const refused = WRITING_TOOLS.has(toolName) && HARNESS_FILES.test(path) ? harnessRefusal(path) : pathRefusal(path, policy.worktree, policy);
        if (refused) return refused;
      }
    }
  }
  return null;
}

/** The heading a run's instructions start with in its system prompt (`run.mjs`, `repositoryInstructions`). */
export const INSTRUCTIONS_HEADING = "# The repository's instructions";
/** Where the process keeps them: omp loads the gate anew for each session, a subagent's included. */
const KEPT = Symbol.for("vera.run.instructions");
/** The messages a compaction summarizes. */
const COMPACTED = ["messagesToSummarize", "turnPrefixMessages", "recentMessages"];

/** The extension omp loads. */
export default function gate(pi) {
  const policy = JSON.parse(process.env[GATE_ENV] ?? "null");
  if (!policy?.worktree || !policy.home) throw new Error(`the run's policy was not handed to the gate (${GATE_ENV})`);
  pi.registerCommand(GATE_COMMAND, { description: "The run's gate is loaded", handler: async () => {} });
  // omp answers an `@path` mention in a turn's text with a message carrying the file, read with no tool call: in a subagent's job, which the model writes, as much as in a
  // prompt. No such message reaches the model.
  pi.on("context", (event) => ({ messages: event.messages.filter((message) => message.role !== "fileMention") }));
  // A compaction summarizes the session's messages without that filter, so the file is taken out of what it was handed too: in place, the arrays being the ones it reads.
  pi.on("session_before_compact", (event) => {
    for (const key of COMPACTED) {
      const messages = event.preparation[key];
      for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) if (messages[index].role === "fileMention") messages.splice(index, 1);
    }
  });
  // omp hands the instructions appended to a run's system prompt to no subagent. The run's own agent starts first and every subagent runs in its process: what it was
  // given is kept, and given to each agent that starts without it.
  pi.on("before_agent_start", (event) => {
    const own = event.systemPrompt.find((part) => part.includes(INSTRUCTIONS_HEADING));
    if (own) globalThis[KEPT] = own.slice(own.indexOf(INSTRUCTIONS_HEADING));
    else if (globalThis[KEPT]) return { systemPrompt: [...event.systemPrompt, globalThis[KEPT]] };
  });
  pi.on("tool_call", async (event) => {
    try {
      const reason = judge(event.toolName, event.input, policy);
      return reason ? { block: true, reason: `Refused by the run's gate: ${reason}` } : undefined;
    } catch (error) {
      return { block: true, reason: `The run's gate could not judge this call, so it is refused: ${String(error?.message ?? error).slice(0, 200)}` };
    }
  });
}

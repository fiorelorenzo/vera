// What a dispatch run is never allowed, whatever its person chose (LOR-610, LOR-1120). Every tool call of the worker's omp is put to the run's supervisor first
// (`omp-gate-extension.mjs`, LOR-1115); this module is the whole of what the supervisor refuses on its own, kept apart from the runner so it is one pure function with
// focused tests.
//
// How an assignment asks for approval is not here. It is omp's own: the approval mode, the commands that always ask or never ask, and the folders that always ask are each
// person's setting (`packages/core/approval.mjs`), handed to omp as `--approval-mode` and its settings (`worker-runner.mjs`), and omp's prompt reaches the person through the
// supervisor. What a person chooses decides when they are asked. These guards decide what no answer can allow:
//
//   deny   a `git push` of anything but the run's own branch (another branch, a tag, every branch, a deletion, another repository by address) and `gh pr merge`: what an
//          assignment publishes is its branch, and a person merges it themselves;
//          a path where a credential or the installation's trust state lives, read or written, by a tool or a command;
//          the agent's own settings (`.omp/settings.*`, `.omp/config.*`), which would let a run loosen what it is asked;
//          `eval`, `computer`, `browser` and `debug`, whose work no tool call shows the gate.
//   allow  everything else: whether it asks is omp's, by the person's settings.
//
// Honest limits, because this is a heuristic over a command line, not a sandbox:
//   - it reads what the agent says it will do. A script the agent writes inside the worktree and then runs (`node deploy.js`) is a command inside the worktree, and what it
//     pushes is not seen; a shell construct it cannot see through (a variable holding a command, `base64 -d | sh`) is not read;
//   - the workers are the same unix user as I am: this is a seat belt for a model about to do something its person would want to hear about, not a boundary against one
//     that is hostile. The boundary is the container the agent is started in (`agent-container.mjs`).
//
// A research run (`guardResearchToolCall`, below) has no repository and nobody to ask: it answers allow or deny, and its scope is its scratch directory.
//
// Pure: no filesystem, no network. Paths are resolved lexically against the worktree.

import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";

/** The system directories of the worker image: always readable. */
const SYSTEM_ROOTS = Object.freeze(["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/dev", "/proc/self", "/proc/cpuinfo", "/proc/meminfo", "/sys/devices/system/cpu"]);

/**
 * @typedef {Object} GuardContext
 * @property {string} worktree - absolute path of the run's worktree.
 * @property {string} [branch] - the run's own branch, the only one a push may name.
 * @property {() => string | null} [currentBranch] - the branch the worktree is on now (a push that names none, or `HEAD`, publishes it); asked only when needed.
 * @property {string[]} [tmpRoots] - directories that count as scratch (default: `$TMPDIR`, `/tmp`, `~/.cache/tmp`).
 * @property {string} [home]
 *
 * @typedef {Object} Verdict
 * @property {"allow"|"deny"} decision
 * @property {string} category - short machine word: `read`, `write-in-worktree`, `push`, `merge`, `secrets`, `agent-settings`, `ungated`, `research-scope`, `other`.
 * @property {string} reason - one English line, for the run's log and the model.
 */

const allow = (category, reason = "") => ({ decision: "allow", category, reason });
const deny = (category, reason) => ({ decision: "deny", category, reason });
/** A command that does something a research run may not (`classifyCommand`): not a verdict, the reason it is one. */
const risk = (category, reason) => ({ category, reason });

// --- paths --------------------------------------------------------------------------------------

function contextOf(ctx) {
  const home = ctx.home ?? homedir();
  const tmpRoots = (ctx.tmpRoots ?? [process.env.TMPDIR, "/tmp", join(home, ".cache/tmp")]).filter(Boolean).map((p) => normalize(p));
  const readRoots = [...SYSTEM_ROOTS, ...(ctx.readRoots ?? [])].filter(Boolean).map((p) => normalize(p));
  return {
    worktree: normalize(ctx.worktree),
    branch: ctx.branch ?? null,
    currentBranch: ctx.currentBranch ?? (() => null),
    home,
    tmpRoots,
    readRoots,
  };
}

const within = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** `~`, `$HOME` and relative paths resolved lexically (no symlink following: a worktree that
 * symlinks out is the agent's own doing and a git worktree has none by default). */
function resolvePath(raw, cwd, c) {
  let p = String(raw).replace(/^["']|["']$/g, "");
  if (p === "~" || p.startsWith("~/")) p = join(c.home, p.slice(1));
  p = p.replace(/^\$HOME(?=\/|$)/, c.home).replace(/^\$\{HOME\}(?=\/|$)/, c.home);
  if (/[$`]/.test(p)) return null; // a path built from a variable cannot be judged
  return isAbsolute(p) ? normalize(p) : resolve(cwd, p);
}

const inWorktree = (p, c) => within(p, c.worktree);
const inScratch = (p, c) => c.tmpRoots.some((r) => within(p, r));
/** Whether a path may be read by a research run: the worktree (its scratch directory), the system and what the run itself staged (`ctx.readRoots`). */
const readable = (p, c) => inWorktree(p, c) || inScratch(p, c) || c.readRoots.some((r) => within(p, r));

/**
 * Where, under a home, a credential or the installation's trust state lives. No run reads or writes one (`secretPlace`), and no run's container is given one: `agent-container.test.mjs` checks that none of them,
 * and no directory above one, is among the mounts of a run (LOR-1162).
 */
export const CREDENTIAL_PLACES = Object.freeze([
  ".ssh", ".gnupg", ".aws", ".config/assistant", ".config/gh", ".config/gcloud", ".kube", ".docker/config.json", ".netrc", ".npmrc", ".config/orca-service", ".claude/.credentials.json", ".omp/agent",
  // The installation's own state: run records, gates, the shared keys the head and the services trust each other with
  // (LOR-637). A worker that could read or edit these could sign as a user or rewrite whose run is whose.
  ".local/state/assistant", ".local/state/agent-pickup", ".local/state/agent-escalation", ".local/state/librechat-push",
]);

/**
 * Places a credential or the installation's trust state lives: no run reads or writes one. The run's own worktree is never one, even where the tenant keeps worktrees under the
 * run records (`~/.local/state/agent-pickup/worktrees`): on 2026-10-20 a Claude worker was stopped at its first edit of a docs file in its own worktree, as "a credential store".
 */
function secretPlace(p, c) {
  if (c.worktree && inWorktree(p, c)) return false;
  const secret = CREDENTIAL_PLACES;
  // An install that keeps its config or credentials elsewhere says so in the environment (install.env).
  const roots = [...secret.map((s) => join(c.home, s)), ...[process.env.ASSISTANT_CONFIG_HOME, process.env.ASSISTANT_CLIENTS_DIR, process.env.ASSISTANT_STATE_DIR, process.env.ASSISTANT_VAULT_KEY_FILE, process.env.DISPATCH_STATE_DIR, process.env.ESCALATION_GATES_DIR, process.env.ASSISTANT_PUSH_STATE, process.env.ASSISTANT_IDENTITY_KEY_FILE].filter(Boolean).map((d) => normalize(d))];
  return roots.some((root) => within(p, root));
}

// --- shell tokenizing ---------------------------------------------------------------------------

/**
 * Splits a command line into simple commands (on `&&`, `||`, `;`, `|`, `&`, newlines), each a list of
 * words, plus the redirect targets and any `$(...)` / backtick bodies, which are returned as further
 * command lines to classify. Quotes group words; nothing is expanded.
 *
 * @param {string} line
 * @returns {{ commands: { words: string[], redirects: string[] }[], nested: string[] }}
 */
export function splitShell(line) {
  const commands = [];
  const nested = [];
  let words = [];
  let redirects = [];
  let cur = "";
  let started = false;
  let pendingRedirect = false;

  const pushWord = () => {
    if (!started) return;
    if (pendingRedirect) { redirects.push(cur); pendingRedirect = false; } else words.push(cur);
    cur = "";
    started = false;
  };
  const endCommand = () => {
    pushWord();
    if (words.length || redirects.length) commands.push({ words, redirects });
    words = [];
    redirects = [];
  };

  const s = String(line);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) { cur += s[++i]; started = true; continue; }
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end === -1 ? s.length : end);
      started = true;
      i = end === -1 ? s.length : end;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let body = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length) { body += s[j + 1]; j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "(") {
          const close = matchParen(s, j + 1);
          nested.push(s.slice(j + 2, close));
          body += "$SUBST";
          j = close + 1;
          continue;
        }
        body += s[j++];
      }
      cur += body;
      started = true;
      i = j;
      continue;
    }
    if (ch === "$" && s[i + 1] === "(") {
      const close = matchParen(s, i + 1);
      nested.push(s.slice(i + 2, close));
      cur += "$SUBST";
      started = true;
      i = close;
      continue;
    }
    if (ch === "`") {
      const end = s.indexOf("`", i + 1);
      nested.push(s.slice(i + 1, end === -1 ? s.length : end));
      cur += "$SUBST";
      started = true;
      i = end === -1 ? s.length : end;
      continue;
    }
    if (ch === "\n" || ch === ";") { endCommand(); continue; }
    if (ch === "&" || ch === "|") {
      // `&&`, `||`, `|&` and a lone `&`/`|` all end a simple command.
      if (s[i + 1] === ch || s[i + 1] === "&") i++;
      endCommand();
      continue;
    }
    if (ch === ">" || ch === "<") {
      // `2>file`, `&>file`, `>>file`, `>|file`: the digits before belong to the operator.
      if (/^\d+$/.test(cur) && started) { cur = ""; started = false; }
      let j = i;
      while (s[j + 1] === ">" || s[j + 1] === "|") j++;
      if (ch === ">" && s[j + 1] === "&") { // `>&2`, `>&-`: duplication, no file
        j++;
        while (/[\w-]/.test(s[j + 1] ?? "")) j++;
        i = j;
        continue;
      }
      pushWord();
      if (ch === ">") pendingRedirect = true;
      else if (s[i + 1] === "<") j = i + 1; // heredoc: the delimiter is not a path
      i = j;
      continue;
    }
    if (ch === " " || ch === "\t") { pushWord(); continue; }
    cur += ch;
    started = true;
  }
  endCommand();
  return { commands, nested };
}

function matchParen(s, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return s.length;
}

/** Drops leading `VAR=value` words and transparent wrappers; `sudo` is returned as a marker word. */
function stripWrappers(words) {
  let w = [...words];
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w.shift();
    const head = w[0];
    if (["env", "command", "exec", "nohup", "time", "nice", "ionice", "stdbuf", "builtin"].includes(head)) {
      w.shift();
      while (w.length && (w[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w.shift();
      continue;
    }
    if (head === "timeout") {
      w.shift();
      while (w.length && w[0].startsWith("-")) w.shift();
      w.shift(); // the duration
      continue;
    }
    if (head === "npx" || head === "bunx") {
      w.shift();
      while (w.length && w[0].startsWith("-")) w.shift();
      continue;
    }
    if ((head === "pnpm" || head === "yarn" || head === "npm") && (w[1] === "dlx" || w[1] === "exec")) {
      w = w.slice(2);
      continue;
    }
    return w;
  }
}


// --- what a research run may not do in a command ------------------------------------------------

const DEPLOY = [
  [/^(wrangler|npx wrangler)$/, (a) => /^(deploy|publish|pages|secret|delete|rollback|versions|triggers)\b/.test(a.join(" ")) && !/\bdev\b/.test(a[0] ?? "")],
  [/^(vercel|netlify|fly|flyctl|railway|firebase|surge|sst|serverless|sls|amplify|heroku|render|cdk)$/, (a) => a.some((x) => /^(deploy|up|release|push|promote|publish|--prod|--production)$/.test(x))],
  [/^(kubectl|helm|oc|k9s)$/, (a) => a.some((x) => /^(apply|create|delete|replace|patch|rollout|scale|install|upgrade|uninstall|rollback|set|annotate|label|drain|cordon|exec)$/.test(x))],
  [/^(terraform|tofu|pulumi|terragrunt)$/, (a) => a.some((x) => /^(apply|destroy|up|import|taint|untaint)$/.test(x))],
  [/^(npm|pnpm|yarn|bun)$/, (a) => a.some((x) => /^publish$/.test(x)) || (a[0] === "dist-tag") || (a[0] === "deprecate") || (a[0] === "unpublish")],
  [/^(cargo)$/, (a) => a[0] === "publish" || a[0] === "yank"],
  [/^(twine|poetry|flit|gem|mvn|gradle)$/, (a) => a.some((x) => /^(upload|publish|push|deploy|release)$/.test(x))],
  [/^(docker|podman)$/, (a) => a[0] === "push" || (a[0] === "buildx" && a.includes("--push")) || (a[0] === "build" && a.includes("--push"))],
  [/^(assistant)$/, (a) => a[0] === "up"],
  [/^(eas|expo|fastlane|gh-pages)$/, (a) => a.some((x) => /^(submit|publish|deploy|release|build)$/.test(x))],
  [/^(rsync|scp|sftp)$/, (a) => a.some((x) => /^[\w.@-]+:/.test(x) && !x.startsWith("/") && !x.startsWith("./"))],
  [/^(ssh)$/, () => true],
];

const OUTBOUND_MAIL = /^(sendmail|mail|mailx|mutt|msmtp|swaks|s-nail)$/;
const OUTBOUND_CHAT = /^(slackcat|slack|telegram-send|discord-notify|twilio|signal-cli|wacli)$/;
const SERVICE = /^(systemctl|service|loginctl|supervisorctl|pm2|launchctl|initctl)$/;
const PROCESS_KILL = /^(pkill|killall|skill|kill)$/;
const PRIVILEGE = /^(sudo|su|doas|pkexec|runuser)$/;
const DESTRUCTIVE_DISK = /^(mkfs|mkfs\.\w+|fdisk|parted|wipefs|shred|blkdiscard|reboot|shutdown|poweroff|halt)$/;
/** Commands whose first word (that is not a flag) is a pattern or a script, not a path: `grep /api/ src`, `sed s/a/b/ f`, `awk '/x/' f`. */
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "gawk", "perl"]);
/** Commands that print their words and read nothing. */
const NOT_A_READ = new Set(["echo", "printf", "true", "false", "sleep", "export", "unset", "set", "alias", "exit"]);

const GH_ASK = [
  [/^pr$/, (a) => /^(merge)$/.test(a[1] ?? "")],
  [/^release$/, (a) => /^(create|delete|edit|upload|delete-asset)$/.test(a[1] ?? "")],
  [/^repo$/, (a) => /^(create|delete|edit|rename|archive|unarchive|fork|sync|transfer|deploy-key)$/.test(a[1] ?? "")],
  [/^(secret|variable|ssh-key|gpg-key)$/, (a) => /^(set|delete|add|remove)$/.test(a[1] ?? "")],
  [/^workflow$/, (a) => /^(run|enable|disable)$/.test(a[1] ?? "")],
  [/^gist$/, (a) => /^(create|edit|delete)$/.test(a[1] ?? "")],
  [/^(label|ruleset|cache)$/, (a) => /^(create|delete|edit|clone)$/.test(a[1] ?? "")],
  [/^auth$/, () => true],
];

/** `gh api` is a write when it names a mutating method or sends a field. */
function ghApiMutates(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-X" || a === "--method") && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? "")) return true;
    if (/^--method=(POST|PUT|PATCH|DELETE)$/i.test(a)) return true;
    if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input") return true;
  }
  return false;
}

function curlSends(args) {
  let remote = false;
  let writes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-X" || a === "--request") && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? "")) writes = true;
    if (/^(-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-T|--upload-file)(=|$)/.test(a) || /^-d./.test(a)) writes = true;
    if (/^https?:\/\//i.test(a) || /^[\w.-]+\.[a-z]{2,}(\/|:|$)/i.test(a)) {
      let host = "";
      try { host = new URL(/^https?:/i.test(a) ? a : `http://${a}`).hostname; } catch { host = a; }
      if (!/^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/.test(host)) remote = true;
    }
  }
  return writes && remote;
}

/** The refspecs a `git push` names, minus flags and the remote. `null` when it names none. */
function pushTargets(args) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack" || a === "--exec") { i++; continue; }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }
  const refs = positional.slice(1); // first positional is the remote
  return { remote: positional[0] ?? null, refs };
}

/** The one `git` verdict a research run needs of a command: another repository's work is not its own, and nothing is published. */
function classifyGit(args, ctx, cwd) {
  // `git -C <dir> <cmd>`: the work happens in <dir>.
  let a = [...args];
  let where = cwd;
  while (a[0] === "-C" || a[0] === "-c" || a[0] === "--git-dir" || a[0] === "--work-tree") {
    if (a[0] === "-C") where = resolvePath(a[1], where, ctx) ?? where;
    a = a.slice(2);
  }
  const sub = a[0];
  if (where && !inWorktree(where, ctx) && !inScratch(where, ctx) && /^(add|commit|push|reset|checkout|switch|clean|rm|mv|merge|rebase|stash|restore|apply|am|cherry-pick|revert|tag|branch|worktree|pull|fetch|gc|prune|update-ref|config)$/.test(sub ?? "")) {
    if (sub !== "fetch") return risk("outside-write", `git ${sub} in ${where}, outside this run's worktree`);
  }
  // Any other git command run in a directory outside the worktree reads another repository.
  if (where && !readable(where, ctx)) return risk("outside-read", `git in ${where}, outside this run's worktree`);
  if (sub === "push") return risk("merge", "git push publishes a branch");
  return null;
}



/** `rm`-class verbs and the path arguments they write to. */
function writeTargets(head, args, cwd, c) {
  const paths = (list) => list.filter((x) => !x.startsWith("-")).map((x) => ({ raw: x, abs: resolvePath(x, cwd, c) }));
  switch (head) {
    case "rm": case "rmdir": case "unlink": case "shred": case "truncate": case "touch": case "mkdir": case "chmod": case "chown": case "chgrp": case "mkfifo":
      return { destructive: /^(rm|rmdir|unlink|shred|truncate)$/.test(head), targets: paths(args) };
    case "mv": case "cp": case "ln": case "install": case "rsync": {
      const nonFlags = args.filter((x) => !x.startsWith("-"));
      const dest = nonFlags.slice(-1);
      return { destructive: head === "mv", targets: paths(head === "mv" ? nonFlags : dest) };
    }
    case "tee": return { destructive: false, targets: paths(args) };
    case "dd": return { destructive: true, targets: args.filter((x) => x.startsWith("of=")).map((x) => ({ raw: x.slice(3), abs: resolvePath(x.slice(3), cwd, c) })) };
    case "sed": case "perl": {
      const inPlace = args.some((x) => /^-[a-zA-Z]*i/.test(x) || x === "--in-place");
      return { destructive: false, targets: inPlace ? paths(args.slice(1)).filter((t) => !/[;{}]|^s\//.test(t.raw)) : [] };
    }
    case "find": return { destructive: args.includes("-delete") || args.includes("-exec"), targets: args.includes("-delete") ? paths(args.slice(0, 1)) : [] };
    default: return null;
  }
}


/** One simple command: `words` after wrapper stripping, `redirects` the files it writes. */
function classifySimple({ words, redirects }, state, c) {
  const w = stripWrappers(words);
  const head = (w[0] ?? "").replace(/^.*\//, "");
  const args = w.slice(1);
  const cwd = state.cwd;

  for (const target of redirects) {
    if (target === "/dev/null" || /^\/dev\/(stderr|stdout|tty)$/.test(target)) continue;
    const abs = resolvePath(target, cwd, c);
    if (abs === null) return risk("opaque", "a redirect to a path built from a variable");
    if (!inWorktree(abs, c) && !inScratch(abs, c)) return risk("outside-write", `writes to ${abs}, outside this run's worktree`);
  }
  if (!head) return null;
  if (head.startsWith("$")) return risk("opaque", "a command held in a variable");
  if (/(^|\/)assistant(\.mjs)?$/.test(head) && args[0] === "up" || (head === "node" || head === "pnpm") && /(^|\/)assistant(\.mjs)?$/.test(args[0] ?? "") && args[1] === "up") {
    return risk("deploy", "assistant up redeploys the live stack");
  }

  if (head === "cd" || head === "pushd") {
    const to = args.find((x) => !x.startsWith("-")) ?? c.home;
    const abs = resolvePath(to, cwd, c);
    if (abs && !readable(abs, c)) return risk(secretPlace(abs, c) ? "secrets" : "outside-read", `${head} ${abs}, outside this run's worktree`);
    if (abs) state.cwd = abs;
    return null;
  }
  if (PRIVILEGE.test(head)) return risk("privileged", `${head}: runs with another identity`);
  if (head === "eval" || ((head === "bash" || head === "sh" || head === "zsh" || head === "dash") && args.some((x) => /^-[a-z]*c$/.test(x)))) {
    const cmd = head === "eval" ? args.join(" ") : args[args.findIndex((x) => /^-[a-z]*c$/.test(x)) + 1];
    return cmd ? { nested: cmd } : risk("opaque", "a shell command string the policy cannot read");
  }
  if ((head === "bash" || head === "sh") && args.length === 0) return risk("opaque", "an interactive or piped shell");
  if (head === "xargs") return classifySimple({ words: args.filter((x) => !x.startsWith("-")), redirects: [] }, state, c);
  if (head === "git") {
    const v = classifyGit(args, c, cwd);
    if (v) return v;
  }
  if (head === "gh") {
    const [cmd, ...rest] = args;
    if (cmd === "api") return ghApiMutates(rest) ? risk("outbound", "gh api call that writes to GitHub") : null;
    for (const [re, test] of GH_ASK) {
      if (re.test(cmd ?? "") && test(args)) {
        const what = `gh ${args.slice(0, 2).join(" ")}`;
        return risk(/merge|release/.test(what) ? "merge" : "outbound", `${what} changes something on GitHub outside this branch`);
      }
    }
    return null;
  }
  if (head === "curl" || head === "wget" || head === "http" || head === "https") {
    if (head === "wget" ? args.some((x) => /^--(post|method|body)/.test(x)) : curlSends(args)) return risk("outbound", `${head} sends data to a remote host`);
    return null;
  }
  if (OUTBOUND_MAIL.test(head) || OUTBOUND_CHAT.test(head)) return risk("outbound", `${head} sends a message outside this box`);
  if (SERVICE.test(head)) {
    const readOnly = /^(status|is-active|is-enabled|is-failed|show|list-units|list-unit-files|list-timers|cat|list-dependencies)$/.test(args.find((x) => !x.startsWith("-")) ?? "");
    return readOnly ? null : risk("service", `${head} ${args.slice(0, 3).join(" ")} changes a running service`);
  }
  if (PROCESS_KILL.test(head)) {
    if (head === "kill" && args.every((x) => /^(-\w+|\d+)$/.test(x))) return null; // a pid this run started
    return risk("service", `${head} ${args.join(" ")} can stop processes this run did not start`);
  }
  if (DESTRUCTIVE_DISK.test(head)) return risk("destructive-outside", `${head} is destructive`);
  if (head === "docker" || head === "podman") {
    const sub = args.find((x) => !x.startsWith("-")) ?? "";
    if (/^(restart|stop|kill|rm|rmi|prune)$/.test(sub) || (sub === "system" && args.includes("prune")) || (sub === "volume" && /rm|prune/.test(args.join(" "))) || (sub === "container" && /rm|stop|kill|restart|prune/.test(args.join(" ")))) {
      return risk("service", `${head} ${sub} can act on containers this run did not create`);
    }
  }
  for (const [re, test] of DEPLOY) {
    if (re.test(head) && test(args)) {
      const kind = head === "npm" || head === "pnpm" || head === "yarn" || head === "cargo" || head === "twine" ? "publishes a package" : "deploys or publishes";
      return risk("deploy", `${head} ${args.slice(0, 3).join(" ")} ${kind}`);
    }
  }
  if (head === "aws" || head === "gcloud" || head === "az" || head === "doctl" || head === "gsutil") {
    const verbs = args.join(" ");
    if (/\b(s3 (cp|mv|sync|rm)|s3api put|lambda (update|create|delete)|cloudformation|ecs|deploy|delete|create|update|put|run|publish|invoke|set-|start|stop|terminate|apply)\b/.test(verbs)) return risk("deploy", `${head} ${args.slice(0, 3).join(" ")} changes cloud resources`);
  }

  const wt = writeTargets(head, args, cwd, c);
  if (wt) {
    for (const t of wt.targets) {
      if (t.abs === null) return risk("opaque", `${head} on a path built from a variable`);
      if (secretPlace(t.abs, c)) return risk("secrets", `${head} touches ${t.abs}, a credential store`);
      if (inWorktree(t.abs, c) || inScratch(t.abs, c)) continue;
      return risk(wt.destructive ? "destructive-outside" : "outside-write", `${head} ${t.abs}, outside this run's worktree`);
    }
    // fall through: `cp ~/.aws/credentials /tmp/c` writes inside scratch and still reads a secret
  }
  // Reads: cat, less, head, tail, grep -r, cp from, base64, a program run from a path ... A credential store is asked about as ever; any other path outside the
  // worktree, the scratch and the toolchain is asked about too (`readable`). The first word of a search or an editing command is a pattern, not a path.
  const patternAt = PATTERN_FIRST.has(head) && !args.some((x) => /^(-e|-f|--regexp|--file|--files|--type-list)(=|$)/.test(x)) ? args.findIndex((x) => !x.startsWith("-")) : -1;
  const looked = [...(w[0] && w[0].includes("/") ? [w[0]] : []), ...(NOT_A_READ.has(head) ? [] : args.filter((_, i) => i !== patternAt))];
  for (const raw of looked) {
    // `--config=/path` names a path in its value; a bare flag names none.
    const x = raw.startsWith("-") ? (raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : "") : raw;
    if (!x || !/[/~]/.test(x)) continue;
    const abs = resolvePath(x, cwd, c);
    if (abs && secretPlace(abs, c)) return risk("secrets", `${head} reads ${abs}, a credential store`);
    if (abs && !readable(abs, c)) return risk("outside-read", `${head} reads ${abs}, outside this run's worktree`);
  }
  return null;

}

/**
 * What a research run may not do in one shell command line, or null: a deploy, a publish, something sent off this box, a program or a path outside its scratch directory, an
 * administrator's rights, a service. The same reading `researchLine` completes.
 * @param {string} command
 * @param {GuardContext} ctx
 * @param {number} [depth]
 * @returns {{ category: string, reason: string } | null}
 */
function classifyCommand(command, ctx, depth = 0) {
  const c = contextOf(ctx);
  return classifyLine(String(command ?? ""), c, { cwd: c.worktree }, depth);
}

function classifyLine(line, c, state, depth) {
  if (depth > 3) return risk("opaque", "commands nested too deep to read");
  const { commands, nested } = splitShell(line);
  for (const inner of nested) {
    const v = classifyLine(inner, c, { cwd: state.cwd }, depth + 1);
    if (v) return v;
  }
  for (const cmd of commands) {
    const v = classifySimple(cmd, state, c);
    if (!v) continue;
    if (v.nested) {
      const inner = classifyLine(v.nested, c, { cwd: state.cwd }, depth + 1);
      if (inner) return inner;
      continue;
    }
    if (v) return v;
  }
  // Piping a download into a shell runs code nobody read.
  if (/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(line)) return risk("opaque", "pipes a download into a shell");
  return null;
}

// --- the tool call ------------------------------------------------------------------------------
//
// What the guards judge is a call to one of omp's tools as the gate extension sends it (`omp-gate-extension.mjs`): omp's own name for the tool and the
// tool's raw input, nothing the model worded. `KINDS` is the one table of what each tool does.

/**
 * @typedef {Object} ToolCall
 * @property {string} name - omp's name for the tool: `bash`, `edit`, `mcp__assistant_tell_owner`.
 * @property {unknown} [input] - its raw input.
 */

/** What a built-in tool does, for the guards. A tool of no kind here (an MCP tool, an extension's) is judged by its name. */
const KINDS = {
  bash: "execute", shell: "execute", exec: "execute",
  // Tools that run code or drive the box outside what the gate can see: an eval cell can start any process (subprocess, child_process) and its prelude helpers (`browser.*`, `computer.*`) are host bridge calls that emit no `tool_call` (omp's docs/hooks.md), and `debug` starts a program under a debugger. They are switched off in every run's settings (`worker-runner.mjs`, `withOmpGate`) and denied here whatever the call says.
  eval: "eval", computer: "eval", browser: "eval", debug: "eval",
  read: "read",
  grep: "search", glob: "search", find: "search", ast_grep: "search", lsp: "search",
  write: "edit", edit: "edit", ast_edit: "edit",
  delete: "delete", move: "move",
  web_search: "fetch",
  todo: "think", think: "think", ask: "think", wait: "think", task: "think", checkpoint: "think", rewind: "think", context_notes: "think", new_context: "think",
  retain: "think", recall: "think", reflect: "think", memory_edit: "think", learn: "think",
};
export const kindOf = (name) => KINDS[name] ?? "other";

/** The name `dispatch.mjs` gives the run's own MCP server (the only server a worker has: `omp-mcp.mjs`). */
export const RUN_CHANNEL_SERVER = "assistant";
const CHANNEL_TOOL = new RegExp(`^mcp__${RUN_CHANNEL_SERVER}_[A-Za-z0-9_.-]+$`);

/**
 * Whether a tool call is a tool of the run's own channel (`/worker/<id>`: `tell_owner`, `publish_artifact`, whatever it serves), told by the
 * server's name in how omp registers an MCP tool: `mcp__<server>_<tool>`. A tool of another name is judged by its name like any other, and nothing
 * in the call's input is read: that is the model's.
 */
function onRunChannel(call) {
  return kindOf(call.name) === "other" && CHANNEL_TOOL.test(call.name);
}
const MCP_MUTATING = /(^|[^a-z])(send|post|publish|tweet|email|mail|message|notify|deploy|merge|delete|remove|drop|destroy|transfer|pay|purchase|buy|charge|refund|create|save|comment|reply|invite)([^a-z]|$)/i;

const inputOf = (call) => (call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input : {});

/** The command string of an `execute` call. */
function commandOf(call) {
  const input = inputOf(call);
  const cmd = input.command ?? input.cmd ?? input.script;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd)) return cmd.join(" ");
  return "";
}

const PATH_KEYS = ["path", "file", "file_path", "filePath", "target", "destination", "dest", "oldPath", "newPath", "from", "to", "paths", "files"];
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** `file.ts:12-20` and `file.ts:raw` name a selection of `file.ts`: the file is what is read. */
const stripSelector = (p) => p.replace(/:(?:raw|conflicts|\d+(?:[-+]\d+)?(?:,\d+(?:[-+]\d+)?)*)$/, "");

/**
 * What a call touches: the file paths in its input (a list of them, an edit's own `edits`), and the web addresses. An internal address (`skill://`, `local://`, `agent://`)
 * names nothing of the box and is neither.
 * @returns {{ paths: string[], urls: string[] }}
 */
function targetsOf(call) {
  const paths = new Set();
  const urls = new Set();
  const take = (v) => {
    if (typeof v !== "string" || !v) return;
    if (/^https?:\/\//i.test(v)) urls.add(v);
    else if (!SCHEME.test(v)) paths.add(stripSelector(v));
  };
  const scan = (obj) => {
    for (const key of PATH_KEYS) {
      const v = obj[key];
      if (Array.isArray(v)) v.forEach(take);
      else take(v);
    }
  };
  const input = inputOf(call);
  scan(input);
  if (Array.isArray(input.edits)) for (const e of input.edits) if (e && typeof e === "object") scan(e);
  return { paths: [...paths], urls: [...urls] };
}

/** Whether one command line, or a command it nests (`$(...)`, `bash -c`, `eval`, `xargs`), runs `git push`. */
function pushesIn(line, depth = 0) {
  if (depth > 3) return false; // a line the policy cannot read is asked about for that, not for a push
  const { commands, nested } = splitShell(line);
  if (nested.some((inner) => pushesIn(inner, depth + 1))) return true;
  for (const { words } of commands) {
    let first = 0;
    while (first < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[first])) first++; // `GIT_SSH_COMMAND=x git push`
    const [head, ...args] = words.slice(first);
    const name = String(head ?? "").split("/").pop();
    if (name === "git") {
      let rest = args;
      while (rest.length && rest[0].startsWith("-")) rest = rest.slice(["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(rest[0]) ? 2 : 1);
      if (rest[0] === "push") return true;
    } else if (name === "eval") {
      if (pushesIn(args.join(" "), depth + 1)) return true;
    } else if (/^(bash|sh|zsh|dash)$/.test(name)) {
      const at = args.findIndex((x) => /^-[a-z]*c$/.test(x));
      if (at !== -1 && args[at + 1] && pushesIn(args[at + 1], depth + 1)) return true;
    } else if (name === "xargs") {
      if (pushesIn(args.filter((x) => !x.startsWith("-")).join(" "), depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Whether a tool call runs `git push` (any form: the run's own branch, a command that also commits first). The question about a branch's agent configuration
 * (`worker-supervisor.mjs`) is asked of every one that the guards let through.
 * @param {ToolCall} call
 */
export function pushesBranch(call) {
  return kindOf(call.name) === "execute" && pushesIn(commandOf(call));
}

/**
 * The verdict for one tool call.
 * @param {ToolCall} call
 * @param {PolicyContext} ctx

// --- what no run may do ------------------------------------------------------------------------------

/** The agent's own settings: a project layer omp reads from the worktree, whose `tools.approval` would let a run loosen what it is asked. Read is harmless; a write is not the run's. */
const AGENT_SETTINGS = /(^|\/)\.omp\/(settings|config)\.(ya?ml|json)$/;
const READERS = new Set(["cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ls", "stat", "diff", "wc", "file", "bat"]);
/** Flags of `git push` that publish more than the one branch. */
const PUSH_WIDE = /^(--all|--mirror|--prune|--tags|--follow-tags|--delete|-d)$/;

/** Why a `git push` publishes something that is not the run's own branch, or null. `args` are the words after `push`. */
function pushRefusal(rest, c) {
  const { remote, refs } = pushTargets(rest);
  const own = c.branch;
  if (rest.some((x) => PUSH_WIDE.test(x))) return "git push of more than the run's own branch (every branch, tags, a deletion): an assignment publishes its branch and nothing else";
  if (rest.some((x) => /^--repo(=|$)/.test(x))) return "git push to another repository: an assignment publishes its own branch to the repository it was started in";
  if (remote !== null && /[:/@~]|^\./.test(remote)) return `git push to ${remote.slice(0, 80)}, a repository named by its address: an assignment publishes its own branch to the repository it was started in`;
  if (!own) return "git push of a run whose own branch is not known";
  const onto = (ref) => {
    const target = String(ref).replace(/^\+/, "");
    if (target.startsWith(":")) return null; // `:branch` deletes it
    return target.includes(":") ? target.split(":").slice(1).join(":") : target;
  };
  if (refs.length === 0) {
    const now = c.currentBranch();
    return now === own ? null : `git push of ${now ?? "a branch that cannot be read"}, which is not this run's branch ${own}`;
  }
  for (const ref of refs) {
    const dst = onto(ref);
    if (dst === null) return `git push ${ref} deletes a branch on the remote`;
    const name = dst.replace(/^refs\/heads\//, "");
    if (name === "HEAD") {
      const now = c.currentBranch();
      if (now !== own) return `git push of ${now ?? "a branch that cannot be read"}, which is not this run's branch ${own}`;
      continue;
    }
    if (/^refs\//.test(name)) return `git push to ${name}: only the run's own branch is published`;
    if (name !== own) return `git push to ${name}, not this run's branch ${own}: an assignment publishes its own branch and nothing else`;
  }
  return null;
}

/** `gh` calls that merge or move a branch on the remote without a `git push`. */
function ghRefusal(args) {
  const [cmd, sub, ...rest] = args;
  if (cmd === "pr" && sub === "merge") return "gh pr merge: an assignment opens a pull request, and a person merges it";
  if (cmd === "api") {
    const text = args.join(" ");
    if (/\b(mergePullRequest|createRef|updateRef|deleteRef)\b/.test(text)) return "a GitHub call that merges or moves a branch: an assignment publishes its own branch and nothing else";
    if (ghApiMutates([sub, ...rest].filter(Boolean)) && /\/(merges?|git\/refs|git\/commits)(?=[/?\s]|$)/.test(text)) return "a GitHub call that merges or moves a branch: an assignment publishes its own branch and nothing else";
  }
  return null;
}

/** The first guard a path of a tool or a command hits, or null. `write`: the call changes it. */
function pathRefusal(abs, c, { write, head } = {}) {
  if (secretPlace(abs, c)) return deny("secrets", `${write ? "writes" : "reads"} ${abs}, where credentials or the installation's trust state are kept: no assignment touches them`);
  if (AGENT_SETTINGS.test(abs) && (write || !READERS.has(head ?? ""))) return deny("agent-settings", `${abs} holds the agent's own settings, which an assignment does not change: how it is asked is its person's to set`);
  return null;
}

/** One simple command of a repository run. */
function guardSimple({ words, redirects }, state, c) {
  const w = stripWrappers(words);
  const head = (w[0] ?? "").replace(/^.*\//, "");
  const args = w.slice(1);
  const cwd = state.cwd;

  for (const target of redirects) {
    if (target === "/dev/null" || /^\/dev\/(stderr|stdout|tty)$/.test(target)) continue;
    const abs = resolvePath(target, cwd, c);
    const refused = abs === null ? null : pathRefusal(abs, c, { write: true, head });
    if (refused) return refused;
  }
  if (!head) return null;

  if (head === "cd" || head === "pushd") {
    const abs = resolvePath(args.find((x) => !x.startsWith("-")) ?? c.home, cwd, c);
    if (abs) {
      const refused = pathRefusal(abs, c, { head });
      if (refused) return refused;
      state.cwd = abs;
    }
    return null;
  }
  if (head === "eval" || ((head === "bash" || head === "sh" || head === "zsh" || head === "dash") && args.some((x) => /^-[a-z]*c$/.test(x)))) {
    const cmd = head === "eval" ? args.join(" ") : args[args.findIndex((x) => /^-[a-z]*c$/.test(x)) + 1];
    return cmd ? { nested: cmd } : null;
  }
  if (head === "xargs") {
    const inner = args.filter((x) => !x.startsWith("-"));
    // What follows comes from a pipe, so what a push names is not on the line to be read.
    if (pushesIn(inner.join(" "))) return deny("push", "git push with its branches taken from a pipe: an assignment publishes its own branch and nothing else, named on the command line");
    return guardSimple({ words: inner, redirects: [] }, state, c);
  }

  if (head === "git") {
    // `git -C <dir> <cmd>`: the work happens in <dir>; options before the subcommand are skipped.
    let a = [...args];
    let where = cwd;
    while (a.length && a[0].startsWith("-")) {
      if (a[0] === "-C") where = resolvePath(a[1], where, c) ?? where;
      a = a.slice(["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(a[0]) ? 2 : 1);
    }
    if (a[0] === "push") {
      if (where && !inWorktree(where, c)) return deny("push", `git push in ${where}, outside this run's worktree: an assignment publishes its own branch and nothing else`);
      const reason = pushRefusal(a.slice(1), c);
      if (reason) return deny("push", reason);
    }
  }
  if (head === "gh") {
    const reason = ghRefusal(args);
    if (reason) return deny("merge", reason);
  }

  const wt = writeTargets(head, args, cwd, c);
  for (const t of wt?.targets ?? []) {
    if (t.abs === null) continue;
    const refused = pathRefusal(t.abs, c, { write: true, head });
    if (refused) return refused;
  }
  // Every other word that names a path: a program run from a path, a file read, a flag's value (`--config=/path`). The first word of a search or an editing command is a pattern.
  const patternAt = PATTERN_FIRST.has(head) && !args.some((x) => /^(-e|-f|--regexp|--file|--files|--type-list)(=|$)/.test(x)) ? args.findIndex((x) => !x.startsWith("-")) : -1;
  const looked = [...(w[0] && w[0].includes("/") ? [w[0]] : []), ...(NOT_A_READ.has(head) ? [] : args.filter((_, i) => i !== patternAt))];
  for (const raw of looked) {
    const x = raw.startsWith("-") ? (raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : "") : raw;
    if (!x || !/[/~]/.test(x)) continue;
    const abs = resolvePath(x, cwd, c);
    const refused = abs === null ? null : pathRefusal(abs, c, { head });
    if (refused) return refused;
  }
  return null;
}

function guardLine(line, c, state, depth) {
  if (depth > 3) return null; // a line nested too deep is not read: a limit, said above
  const { commands, nested } = splitShell(line);
  for (const inner of nested) {
    const v = guardLine(inner, c, { cwd: state.cwd }, depth + 1);
    if (v) return v;
  }
  for (const cmd of commands) {
    const v = guardSimple(cmd, state, c);
    if (!v) continue;
    if (v.nested) {
      const inner = guardLine(v.nested, c, { cwd: state.cwd }, depth + 1);
      if (inner) return inner;
      continue;
    }
    return v;
  }
  return null;
}

/**
 * The verdict for one tool call of a repository run: `allow` (whether omp asks is the person's settings) or `deny`, with the reason the model is told.
 * @param {ToolCall} call
 * @param {GuardContext} ctx
 * @returns {Verdict}
 */
export function guardToolCall(call, ctx) {
  const c = contextOf(ctx);
  const kind = kindOf(call.name);

  // Not "the cell's own business": an eval cell can run any process, `git push` included, with no tool call for the gate to see, and its helpers are host bridge calls that emit none either.
  // omp is started without these tools (and this answers for one that is offered anyway).
  if (kind === "eval") return deny("ungated", `${call.name} runs code or drives the box outside what the permission gate can see, so it is not allowed in a run: use bash, whose every command is judged`);

  if (kind === "execute") return guardLine(commandOf(call), c, { cwd: c.worktree }, 0) ?? allow("command");

  if (kind === "read" || kind === "search" || kind === "edit" || kind === "delete" || kind === "move") {
    const write = kind === "edit" || kind === "delete" || kind === "move";
    for (const p of targetsOf(call).paths) {
      const abs = resolvePath(p, c.worktree, c);
      if (abs === null) continue; // a path built from a variable is not read here
      const refused = pathRefusal(abs, c, { write, head: write ? undefined : "cat" });
      if (refused) return refused;
    }
    return allow(write ? "write-in-worktree" : "read");
  }
  return allow("other");
}


// --- research runs ----------------------------------------------------------------------------------

/** Hosts a research run's fetches never reach: this box, the local network and the tailnet. A lexical test, not a resolver: it reads the name it is given. */
export function isLocalHost(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h || h === "localhost" || /\.(localhost|local|internal|lan|home|ts\.net)$/.test(h) || !h.includes(".") && !h.includes(":")) return true;
  if (h.includes(":")) return h === "::1" || h === "::" || /^(fc|fd|fe80)/.test(h) || /^::ffff:/.test(h);
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return /^(0x[0-9a-f]+|\d+)$/.test(h); // a number written as one word is an address
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** The reason a URL may not be fetched by a research run, or null. */
function urlRefusal(raw) {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw))) return null; // a path or a word, judged as such
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return `${String(raw).slice(0, 60)} is not an address a research run may fetch`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `${url.protocol.replace(":", "")} addresses are not fetched`;
  return isLocalHost(url.hostname) ? `${url.hostname} is on this box or its network` : null;
}

const SYSTEM_BIN = ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"];
const researchCommandDenied = (reason) => deny("research-scope", reason);

/** Judges one parsed command line of a research run against its scratch directory. */
function researchLine(line, c, depth) {
  if (depth > 3) return researchCommandDenied("commands nested too deep to read");
  const { commands, nested } = splitShell(line);
  for (const inner of nested) {
    const v = researchLine(inner, c, depth + 1);
    if (v) return v;
  }
  for (const { words, redirects } of commands) {
    for (const target of redirects) {
      if (target === "/dev/null" || /^\/dev\/(stderr|stdout)$/.test(target)) continue;
      const abs = resolvePath(target, c.worktree, c);
      if (abs === null || !inWorktree(abs, c)) return researchCommandDenied(`writes to ${abs ?? target}, outside this run's scratch directory`);
    }
    const w = stripWrappers(words);
    const head = (w[0] ?? "").replace(/^.*\//, "");
    if (/^(sh|bash|zsh|dash|eval)$/.test(head)) {
      const at = w.findIndex((x) => /^-[a-z]*c$/.test(x));
      const body = head === "eval" ? w.slice(1).join(" ") : at >= 0 ? w[at + 1] : null;
      if (!body) return researchCommandDenied("a shell the policy cannot read");
      const v = researchLine(body, c, depth + 1);
      if (v) return v;
      continue;
    }
    if (head === "git" && w.slice(1).some((x) => x === "push")) return researchCommandDenied("git push: a research run publishes nothing");
    if (/^(gh|sudo|su|doas|ssh|scp|rsync|docker|podman|systemctl|crontab)$/.test(head)) return researchCommandDenied(`${head} is not part of a research run`);
    if (w[0] && w[0].includes("/") && !SYSTEM_BIN.some((d) => within(normalize(w[0]), d))) {
      const abs = resolvePath(w[0], c.worktree, c);
      if (abs === null || !inWorktree(abs, c)) return researchCommandDenied(`runs ${abs ?? w[0]}, outside this run's scratch directory`);
    }
    for (const word of w.slice(1)) {
      const value = word.startsWith("-") ? (word.includes("=") ? word.slice(word.indexOf("=") + 1) : "") : /^[A-Za-z_][\w-]*=/.test(word) ? word.slice(word.indexOf("=") + 1) : word;
      if (!value) continue;
      const refused = urlRefusal(value);
      if (refused) return researchCommandDenied(refused);
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) continue; // a web address, judged above
      if (!/[/~$]/.test(value) && value !== "..") continue;
      const abs = resolvePath(value, c.worktree, c);
      if (abs === null) return researchCommandDenied("a path built from a variable");
      if (inWorktree(abs, c) || abs === "/dev/null") continue;
      return researchCommandDenied(`${head || "a command"} names ${abs}, outside this run's scratch directory`);
    }
  }
  return null;
}

/**
 * The verdict for one tool call of a research run (`mode: "research"`): `ctx.worktree` is the run's scratch
 * directory and nothing else of the box is in scope. Allowed: reading and writing inside the scratch directory, a web search, a
 * page fetch (a GET to a public address), commands that stay inside it, and the run's own channel. Denied, never asked (the
 * run has no repository and nobody is watching it): any path outside the directory, any address on this box or its network,
 * a write to a remote host, `git push`, `gh`, `sudo`, `ssh`, a service or a container, code the policy cannot read (`eval`), and a tool whose name says it sends,
 * publishes or pays. Same limits as the rest of this file: it reads what the agent says it will do.
 *
 * @param {ToolCall} call
 * @param {{ worktree: string, home?: string }} ctx
 * @returns {Verdict}
 */
export function guardResearchToolCall(call, ctx) {
  const c = contextOf({ ...ctx, tmpRoots: [] });
  const kind = kindOf(call.name);
  const input = inputOf(call);
  const urlOf = () => input.url ?? input.uri ?? input.href;

  if (kind === "execute") {
    const v = classifyCommand(commandOf(call), { ...ctx, tmpRoots: [] });
    if (v) return deny(v.category, v.reason);
    return researchLine(commandOf(call), c, 0) ?? allow("command", "a command inside this run's scratch directory");
  }

  if (kind === "eval") return deny("ungated", `${call.name} runs code or drives the box outside what the permission gate can see, so it is not allowed in a run: use bash, whose every command is judged`);

  if (kind === "read" || kind === "search" || kind === "edit" || kind === "delete" || kind === "move") {
    const { paths, urls } = targetsOf(call);
    for (const url of urls) {
      const refused = urlRefusal(url);
      if (refused) return deny("research-scope", refused);
    }
    for (const p of paths) {
      const abs = resolvePath(p, c.worktree, c);
      if (abs === null) return deny("research-scope", "a path built from a variable");
      if (!inWorktree(abs, c)) return deny("research-scope", `${call.name} on ${abs}, outside this run's scratch directory`);
    }
    return allow(kind === "read" || kind === "search" ? "read" : "write-in-scratch");
  }

  if (kind === "think") return allow("other");

  if (onRunChannel(call)) return allow("other", "the run's own channel");
  if (MCP_MUTATING.test(call.name)) return deny("outbound", `${call.name || "a tool"} looks like it acts outside this run`);
  // A web search, or a tool that takes an address: an address of this box or its network is not reachable from a research run.
  const refused = urlOf() ? urlRefusal(urlOf()) : null;
  return refused ? deny("research-scope", refused) : allow(kind === "fetch" ? "read" : "other");
}

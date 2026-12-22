// What a run is allowed and how its omp is configured whatever the repository carries. A repository is untrusted input: omp would read its settings, extensions, hooks,
// tools, MCP files, reviewer roster and `.env` by itself. The layers against that, each measured on the pinned omp (`hostile-repo.test.mjs`):
//
//   - omp starts outside the worktree (`launch.mjs`, `--cwd`), so a `.env` of the repository is not loaded into its environment;
//   - `.omp/` and the `WATCHDOG` files are kept out of the checkout (`run.mjs`, `hideHarnessFiles`), because omp's own source, which the run's MCP servers and reviewers
//     need, reads their project half, and no setting closes the reviewer roster;
//   - omp reads no instruction file (`--no-context-files`): it would expand their `@path` imports from anywhere. The run reads them itself, inside the worktree only;
//   - every other source of another tool's configuration is disabled, project MCP and LSP configuration are off, and extension discovery is off with the gate as the one
//     extension loaded;
//   - the settings are read back and the run is refused when one differs (`run.mjs`).

/** The built-in tools a run has, as `get_state` lists them: what `read back` holds the process to. MCP servers are mounted as commands beside them. */
export const PINNED_TOOLS = Object.freeze(["read", "bash", "edit", "glob", "grep", "task", "wait", "todo", "web_search", "write"]);

/** Model catalogs omp would fetch with no account, and its maker's own service. */
export const UNUSED_MODEL_PROVIDERS = Object.freeze(["alibaba-coding-plan", "charm-hyper", "commandcode", "kilo", "venice", "zenmux", "stencil"]);

/** Where omp looks for other tools' configuration and for instruction files, `agents-md` and `claude-md`: a run is handed a repository's instructions as text (`run.mjs`). */
const FOREIGN_SOURCES = ["agents-md", "claude-md", "claude", "claude-plugins", "codex", "cursor", "gemini", "opencode", "cline", "windsurf", "vscode", "github", "agents", "mcp-json", "ssh-json", "ssh-config", "omp-plugins", "agent-plugins", "skillshare"];

/**
 * The overlay of a run, over the quiet settings. `models` is `{ default, smol?, slow?, task?, ... }` (`provider/model`), `approvalMode` one of omp's, `reviewers` the
 * advisor roster (`{ name, instructions, tools? }`; none means no advisor), `advisorModel` the model they review with.
 */
export function runSettings({ models, approvalMode = "yolo", reviewers = [], advisorModel }) {
  return {
    disabledProviders: [...UNUSED_MODEL_PROVIDERS, ...FOREIGN_SOURCES],
    // Restated for every role, the advisor included: omp otherwise chooses a model of its own for a role nobody set.
    modelRoles: { ...models, ...(reviewers.length ? { advisor: advisorModel ?? models.default } : {}) },
    tools: { approvalMode, approval: { eval: "deny", browser: "deny", computer: "deny", debug: "deny" }, intentTracing: true },
    bash: { patterns: [], allowedEnvVars: [] },
    mcp: { enableProjectConfig: false, startupTimeoutMs: 0 },
    lsp: { projectConfig: false, localBinaries: false, workspaceDiagnostics: false },
    eval: { py: false, js: false },
    browser: { enabled: false },
    computer: { enabled: false },
    advisor: { enabled: reviewers.length > 0 },
    memory: { backend: "off" },
    // A card's text is not trusted: no word in it turns on a mode.
    magicKeywords: { enabled: false },
    secrets: { enabled: "on" },
    // Web search only through a service the run was given, never a keyless third party.
    providers: { webKeyless: false },
  };
}

/** The roster file omp reads from the run's own agent directory. Reviewers only read: a tool that writes is refused here. */
export function watchdogYml(reviewers) {
  const readOnly = new Set(["read", "grep", "glob", "recall"]);
  return `${JSON.stringify({
    // A roster entry has a cadence of its own (`turn` unless said), whatever `advisor.reviewMode` is.
    advisors: reviewers.map(({ name, instructions = "", tools = ["read", "grep", "glob"], reviewMode = "turn" }) => {
      const writing = tools.filter((tool) => !readOnly.has(tool));
      if (writing.length) throw new Error(`the reviewer ${name} may only read, not ${writing.join(", ")}`);
      return { name, tools, instructions, reviewMode };
    }),
  }, null, 2)}\n`;
}

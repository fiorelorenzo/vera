// The connectors a person has in Vera, on a machine (LOR-936): written under their Vera name into omp's user file, or (when every voice that mounts one is
// a client's) only into the folders this machine maps to that client and the git checkouts below them; taken out again, one server at a time through the
// manifest, when they leave the list; and never anywhere the person's own files are touched (Claude Code's and Codex's files included: this client does not
// write there). Everything runs against a temporary HOME and a fake head. A machine key is built at run time (testkit) and never appears as a literal here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, disconnect, foldersAdd, foldersRemove, install, main, normalizeConnectors, projectDirs, sync } from "./vera.mjs";
import { KEY, TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { needsBinary } from "../../deploy/test-sandbox/prerequisites.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const NEEDS_GIT = needsBinary("git");
const WHOLE = { memory: false, skills: false, rules: false, connectors: true };
const CHAT = { id: "chat", label: "Chat", client: null };
const ACME = { id: "acme", label: "Acme", client: "acme" };
const connector = (name, ...voices) => ({ name, title: `${name} (title)`, voices });

const read = (home, rel) => readFileSync(join(home, rel), "utf8");
const json = (home, rel) => JSON.parse(read(home, rel));
const mode = (home, rel) => lstatSync(join(home, rel)).mode & 0o777;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const urlOf = (relay, name) => `${relay.origin}/api/machines/remote/connectors/${name}/mcp`;
const wrapperOf = (home) => `'${join(home, ".local/bin/vera")}'`;
const authCommandOf = (home) => `!${wrapperOf(home)} auth-header`;
/** Everything outside the client's own directory: the files of the owner and of the agents, which are what a roundtrip must leave as it found them. */
const outsideClient = (snap) => Object.fromEntries(Object.entries(snap).filter(([path]) => !path.startsWith(".local/share/vera")));

const OWN_CLAUDE_JSON = '{"numStartups":3,"mcpServers":{"own-tool":{"type":"http","url":"http://127.0.0.1:2/mcp"}}}\n';
const OWN_CODEX_TOML = 'model = "gpt-5"\n\n[projects."/home/x/work"]\ntrust_level = "trusted"\n';

/** The owner's files: their own server in omp's file, and Claude Code's and Codex's files, which are theirs and stay as they are. */
function ownersFiles(home) {
  put(home, ".omp/agent/mcp.json", '{\n  "mcpServers": {\n    "own-tool": { "type": "http", "url": "http://127.0.0.1:1/mcp" }\n  }\n}\n');
  put(home, ".claude.json", OWN_CLAUDE_JSON, 0o644);
  mkdirSync(join(home, ".claude"), { recursive: true });
  put(home, ".codex/config.toml", OWN_CODEX_TOML, 0o644);
}

/** Claude Code's and Codex's files are not this client's to write: they are what the person had. */
function assertOtherAgentsUntouched(home) {
  assert.equal(read(home, ".claude.json"), OWN_CLAUDE_JSON);
  assert.equal(read(home, ".codex/config.toml"), OWN_CODEX_TOML);
}

/** An empty `.git` is all the client needs to see a checkout. */
const checkout = (home, rel) => mkdirSync(join(home, rel, ".git"), { recursive: true });

/** `work/acme` (mapped to the client in most tests) with two checkouts below it, and what the walk must not see; `work/other` is not mapped. */
function projects(home) {
  for (const rel of ["work/acme/app", "work/acme/libs/tools", "work/other/site"]) checkout(home, rel);
  for (const rel of ["work/acme/.cache/repo", "work/acme/node_modules/pkg", "work/acme/app/vendor/sub"]) checkout(home, rel);
  mkdirSync(join(home, "work/acme/notes"), { recursive: true });
}
const MAPPED = ["work/acme", "work/acme/app", "work/acme/libs/tools"];
const NOT_MAPPED = ["work/other/site", "work/acme/notes", "work/acme/.cache/repo", "work/acme/node_modules/pkg", "work/acme/app/vendor/sub"];
const PROJECT_FILE = ".omp/mcp.json";
/** The project files of the other agents: this client never makes them. */
const OTHER_PROJECT_FILES = [".mcp.json", ".codex/config.toml"];

async function withMachine(fn, { receives = WHOLE, connectors = [], prepare = (home) => { ownersFiles(home); projects(home); }, git = false, setup } = {}) {
  const t = tempHome();
  const relay = await fakeRelay({ receives });
  relay.state.connectors = connectors;
  if (git) symlinkSync(REAL_GIT, join(t.bin, "git"));
  setup?.(t);
  prepare(t.home, t);
  const calls = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(t.bin, calls) });
  const before = snapshot(t.home);
  try {
    await fn({ t, relay, ctx, calls, before, home: t.home });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

const pair = (ctx, relay) => connect(ctx, { origin: relay.origin, ticket: TICKET });
const mapFolder = (ctx, home, rel = "work/acme", client = "acme") => foldersAdd(ctx, client, join(home, rel));
const quietSync = (ctx) => sync(ctx, { quiet: true });

test("a connector on a voice that is not a client's goes under its Vera name into omp's user file, and a mixed one goes nowhere else", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    await quietSync(ctx);

    const omp = json(home, ".omp/agent/mcp.json");
    assert.deepEqual(Object.keys(omp.mcpServers), ["own-tool", "linear-acme", "notes-home"]);
    assert.deepEqual(omp.mcpServers["linear-acme"], { type: "http", url: urlOf(relay, "linear-acme"), headers: { Authorization: authCommandOf(home) } });
    assert.ok(!read(home, ".omp/agent/mcp.json").includes(KEY), "omp reads the key from the key file through a command, it is never written in mcp.json");
    assert.deepEqual(omp.mcpServers["own-tool"], { type: "http", url: "http://127.0.0.1:1/mcp" });
    assertOtherAgentsUntouched(home);

    // `linear-acme` is mounted on a client's voice too, and the folder is mapped to that client: it is still the person's own, so no project file exists.
    for (const dir of [...MAPPED, ...NOT_MAPPED]) for (const file of [PROJECT_FILE, ...OTHER_PROJECT_FILES]) assert.ok(!existsSync(join(home, dir, file)), `${dir}/${file}`);

    const head = relay.connectorRequests().at(-1);
    assert.equal(head.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(relay.statuses().at(-1).agents.map((agent) => [agent.name, agent.configured.connectors]), [["omp", true]]);

    ctx.lines.length = 0;
    assert.equal(await main(["status"], ctx), 0);
    assert.match(ctx.lines.join("\n"), /Connector: linear-acme \(every project\)/);
    assert.match(ctx.lines.join("\n"), /Connector: notes-home \(every project\)/);
    assert.match(ctx.lines.join("\n"), /Folder: acme {2}.*\/work\/acme/);

    // Installing again, or syncing again, changes nothing.
    const settled = snapshot(home);
    assert.equal(await main(["install"], ctx), 0);
    await quietSync(ctx);
    const again = snapshot(home);
    delete settled[".local/share/vera/state.json"];
    delete again[".local/share/vera/state.json"];
    assert.deepEqual(again, settled);

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [connector("linear-acme", CHAT, ACME), connector("notes-home", CHAT)] });
});

test("a connector that only clients' voices mount is never in a user file, and goes into the mapped folder and the checkouts below it, nowhere else", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    const userFile = read(home, ".omp/agent/mcp.json");
    assert.ok(!existsSync(join(home, "work/acme", PROJECT_FILE)), "nothing is mapped yet, so nothing is written");
    const workBefore = snapshot(join(home, "work"));

    ctx.lines.length = 0;
    await mapFolder(ctx, home);
    assert.match(ctx.lines.join("\n"), /Mapped .*\/work\/acme to acme\./);
    const url = urlOf(relay, "acme-crm");
    for (const dir of MAPPED) {
      assert.deepEqual(json(home, `${dir}/${PROJECT_FILE}`), { mcpServers: { "acme-crm": { type: "http", url, headers: { Authorization: authCommandOf(home) } } } });
      assert.ok(!read(home, `${dir}/${PROJECT_FILE}`).includes(KEY));
      for (const file of OTHER_PROJECT_FILES) assert.ok(!existsSync(join(home, dir, file)), `${dir}/${file} is for another agent`);
    }
    for (const dir of NOT_MAPPED) assert.ok(!existsSync(join(home, dir, PROJECT_FILE)), `${dir} is not a place for it`);
    assert.equal(read(home, ".omp/agent/mcp.json"), userFile, "the user file is as it was");
    assertOtherAgentsUntouched(home);
    assert.deepEqual(relay.statuses().at(-1).agents.map((agent) => agent.configured.connectors), [true]);

    ctx.lines.length = 0;
    await main(["status"], ctx);
    assert.match(ctx.lines.join("\n"), /Connector: acme-crm \(3 folders\)/);
    ctx.lines.length = 0;
    await main(["folders", "list"], ctx);
    assert.deepEqual(ctx.lines, [`acme  ${join(home, "work/acme")}`]);

    // Unmapping takes every one of them away again, and the folders are as they were.
    ctx.lines.length = 0;
    await foldersRemove(ctx, "acme", join(home, "work/acme"));
    assert.match(ctx.lines.join("\n"), /Unmapped .*\/work\/acme from acme\./);
    assert.deepEqual(snapshot(join(home, "work")), workBefore);

    await mapFolder(ctx, home);
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [connector("acme-crm", ACME)] });
});

test("a connector that leaves the list, or a place it no longer qualifies for, is taken out of every file it was written to and nothing else", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    const baseline = outsideClient(snapshot(home));

    const mine = connector("linear-acme", CHAT);
    const theirs = connector("acme-crm", ACME);
    relay.state.connectors = [mine, theirs];
    await quietSync(ctx);
    assert.ok(read(home, ".omp/agent/mcp.json").includes("linear-acme"));
    assert.ok(existsSync(join(home, "work/acme/app", PROJECT_FILE)));

    // The client's connector is gone from the list: its project files go, the user connector stays.
    relay.state.connectors = [mine];
    await quietSync(ctx);
    for (const dir of MAPPED) assert.ok(!existsSync(join(home, dir, PROJECT_FILE)), dir);
    assert.ok(!existsSync(join(home, "work/acme/app/.omp")), "the directory this client made went with its file");
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["own-tool", "linear-acme"]);

    // Its voices changed scope: now on a voice that is not a client's, it is a user connector and the project files stay away.
    relay.state.connectors = [mine, { ...theirs, voices: [ACME, CHAT] }];
    await quietSync(ctx);
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["own-tool", "linear-acme", "acme-crm"]);
    assert.ok(!existsSync(join(home, "work/acme/app", PROJECT_FILE)));
    // And back to a client's voice only: out of the user file, into the folders.
    relay.state.connectors = [mine, theirs];
    await quietSync(ctx);
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["own-tool", "linear-acme"]);
    assert.ok(existsSync(join(home, "work/acme/app", PROJECT_FILE)));

    // A checkout that disappears is forgotten; the others keep theirs.
    rmSync(join(home, "work/acme/libs"), { recursive: true });
    await quietSync(ctx);
    assert.ok(existsSync(join(home, "work/acme/app", PROJECT_FILE)));
    assert.ok(!existsSync(join(home, "work/acme/libs")));

    // The folder is unmapped: what was written under it goes.
    await foldersRemove(ctx, "acme", join(home, "work/acme"));
    for (const dir of ["work/acme", "work/acme/app"]) assert.ok(!existsSync(join(home, dir, PROJECT_FILE)), dir);

    // The last one leaves: every file is as it was before the first connector, byte for byte.
    await mapFolder(ctx, home);
    relay.state.connectors = [];
    await quietSync(ctx);
    mkdirSync(join(home, "work/acme/libs/tools/.git"), { recursive: true });
    assert.deepEqual(outsideClient(snapshot(home)), baseline);

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [] });
});

test("what the person already has is left byte for byte: other servers stay, and a same-named server that is not this client's is noted, never replaced", async () => {
  const foreignUser = '{\n  "mcpServers": {\n    "own-tool": { "type": "http", "url": "http://127.0.0.1:1/mcp" },\n    "linear-acme": { "type": "http", "url": "https://mine.example.test/mcp" }\n  }\n}\n';
  const foreignProject = '{"mcpServers":{"mine":{"type":"stdio","command":"x"},"acme-crm":{"type":"http","url":"https://mine.example.test/mcp"}}}';
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    ctx.lines.length = 0;
    await sync(ctx, {});
    const notes = ctx.lines.join("\n");
    assert.match(notes, /mcpServers\.linear-acme already exists and is not this client's/);
    assert.match(notes, /mcpServers\.acme-crm already exists and is not this client's/);

    assert.equal(read(home, ".omp/agent/mcp.json"), foreignUser);
    assert.equal(read(home, `work/acme/app/${PROJECT_FILE}`), foreignProject);
    assertOtherAgentsUntouched(home);
    // What is not in the way is written: the other places.
    assert.deepEqual(json(home, `work/acme/${PROJECT_FILE}`).mcpServers["acme-crm"].url, urlOf(relay, "acme-crm"));
    assert.equal(relay.statuses().at(-1).agents.find((agent) => agent.name === "omp").configured.connectors, false);

    relay.state.connectors = [];
    await quietSync(ctx);
    assert.equal(read(home, ".omp/agent/mcp.json"), foreignUser);
    assert.equal(read(home, `work/acme/app/${PROJECT_FILE}`), foreignProject);
    assert.ok(!existsSync(join(home, "work/acme", PROJECT_FILE)));

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, {
    connectors: [connector("linear-acme", CHAT), connector("acme-crm", ACME)],
    prepare: (home) => {
      ownersFiles(home);
      put(home, ".omp/agent/mcp.json", foreignUser);
      projects(home);
      put(home, `work/acme/app/${PROJECT_FILE}`, foreignProject);
    },
  });
});

test("the head answering 403 or 404 removes every connector; a 5xx, or no network, leaves them all", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    await quietSync(ctx);
    const written = snapshot(home);
    const intact = () => {
      const now = snapshot(home);
      for (const snap of [now, written]) delete snap[".local/share/vera/state.json"];
      assert.deepEqual(now, written);
    };
    assert.ok(existsSync(join(home, "work/acme/app", PROJECT_FILE)));

    relay.state.connectorsAnswer = { status: 502, body: { code: "BAD_GATEWAY" } };
    ctx.lines.length = 0;
    await sync(ctx, {});
    assert.match(ctx.lines.join("\n"), /Connectors were left as they are \(Vera answered 502\)/);
    intact();
    relay.state.connectorsAnswer = { status: 500, body: null };
    await quietSync(ctx);
    intact();

    // Offline: a quiet sync cannot even ask, and leaves everything as it is.
    const online = ctx.fetch;
    ctx.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    assert.equal((await quietSync(ctx)).offline, true);
    intact();
    // A sync that reaches the bundle but not the list leaves them too.
    ctx.fetch = async (url, init) => {
      if (String(url).endsWith("/connectors")) throw new TypeError("fetch failed");
      return online(url, init);
    };
    await quietSync(ctx);
    intact();
    ctx.fetch = online;

    relay.state.connectorsAnswer = { status: 403, body: { code: "SECTION_NOT_GRANTED" } };
    await quietSync(ctx);
    assert.ok(!existsSync(join(home, "work/acme/app", PROJECT_FILE)));
    assert.ok(!read(home, ".omp/agent/mcp.json").includes("linear-acme"));

    relay.state.connectorsAnswer = null;
    await quietSync(ctx);
    assert.ok(read(home, ".omp/agent/mcp.json").includes("linear-acme"), "the list is back, so the connectors are");
    relay.state.connectorsAnswer = { status: 404, body: { code: "CONNECTORS_NOT_CONFIGURED" } };
    await quietSync(ctx);
    assert.ok(!existsSync(join(home, "work/acme/app", PROJECT_FILE)));
    assert.ok(!read(home, ".omp/agent/mcp.json").includes("linear-acme"), "not configured is an empty list");

    // A 403 with another code is not a statement about this machine: nothing is removed.
    relay.state.connectorsAnswer = null;
    await quietSync(ctx);
    relay.state.connectorsAnswer = { status: 403, body: { code: "SOMETHING_ELSE" } };
    await quietSync(ctx);
    assert.ok(read(home, ".omp/agent/mcp.json").includes("linear-acme"));

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [connector("linear-acme", CHAT), connector("acme-crm", ACME)] });
});

test("a machine that does not receive connectors never asks for them, and one that stops receiving them loses every entry; a machine that receives neither skills nor rules still gets them", async () => {
  await withMachine(async ({ relay, ctx, home }) => {
    await pair(ctx, relay);
    await quietSync(ctx);
    assert.equal(relay.connectorRequests().length, 0, "the pairing answer did not say connectors, so there is no request");
    assert.equal(json(home, ".config/vera/machine.json").receives.connectors, false);
    assert.ok(!read(home, ".omp/agent/mcp.json").includes("linear-acme"));
  }, { receives: { memory: false, skills: true, rules: true }, connectors: [connector("linear-acme", CHAT)] });

  await withMachine(async ({ relay, ctx, before, home }) => {
    relay.state.bundleForbidden = true;
    await pair(ctx, relay);
    assert.ok(read(home, ".omp/agent/mcp.json").includes("linear-acme"), "the bundle answered 403 and the connectors came anyway");
    const path = join(home, ".config/vera/machine.json");
    writeFileSync(path, `${JSON.stringify({ ...json(home, ".config/vera/machine.json"), receives: { ...WHOLE, connectors: false } })}\n`, { mode: 0o600 });
    await quietSync(ctx);
    assert.ok(!read(home, ".omp/agent/mcp.json").includes("linear-acme"));
    assertOtherAgentsUntouched(home);
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [connector("linear-acme", CHAT)] });
});

test("names a connector may not take are skipped", async () => {
  const raw = [
    connector("linear-acme", CHAT, ACME),
    connector("memory", CHAT),
    connector("skills", CHAT),
    connector("browser-main", CHAT),
    connector("Browser", CHAT),
    connector("bad name", CHAT),
    connector("-lead", CHAT),
    connector("x".repeat(65), CHAT),
    connector("linear-acme", CHAT),
    connector("no-voices"),
    { name: "no-list" },
    connector("odd-client", { id: "v", label: "V", client: "Not Valid" }),
    connector("mixed-odd", CHAT, { id: "v", label: "V", client: "Not Valid" }),
    { name: "dotted.name", title: "  ", voices: [ACME, { id: "x", label: "X", client: "acme" }] },
  ];
  const list = normalizeConnectors(raw);
  assert.deepEqual(list.map((entry) => entry.name), ["linear-acme", "mixed-odd", "dotted.name"]);
  assert.deepEqual(list[1].voices, [{ id: "chat", label: "Chat", client: null }], "a voice with a client name that is not valid is left out, never read as the person's own");
  assert.equal(list[2].title, "dotted.name");

  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    const user = read(home, ".omp/agent/mcp.json");
    assert.ok(user.includes('"linear-acme"'));
    for (const name of ["memory", "skills", "browser-main", "Browser", "bad name", "-lead"]) assert.ok(!user.includes(`"${name}"`), name);
    assert.ok(read(home, `work/acme/app/${PROJECT_FILE}`).includes('"dotted.name"'));
    await foldersRemove(ctx, "acme", join(home, "work/acme"));
    assert.ok(!existsSync(join(home, "work/acme/app", PROJECT_FILE)));
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: raw });
});

test("the folder walk: the folder itself, then each checkout below it, five levels down at most, not into dot-directories, node_modules or another checkout, 200 at most", () => {
  const t = tempHome();
  try {
    const root = join(t.home, "root");
    for (const rel of ["d1/d2/d3/d4/r5", "d1/d2/d3/d4/d5/r6", "r1", ".dot/r", "node_modules/r", "plain/x"]) mkdirSync(join(root, rel), { recursive: true });
    for (const rel of ["d1/d2/d3/d4/r5", "d1/d2/d3/d4/d5/r6", "r1", ".dot/r", "node_modules/r"]) mkdirSync(join(root, rel, ".git"));
    mkdirSync(join(root, "r1/inner/.git"), { recursive: true });
    symlinkSync(join(root, "r1"), join(root, "link"));
    writeFileSync(join(root, "gitfile-checkout.txt"), "not a folder\n");
    mkdirSync(join(root, "worktree"));
    writeFileSync(join(root, "worktree/.git"), "gitdir: /elsewhere\n");
    assert.deepEqual(projectDirs(root), [root, join(root, "d1/d2/d3/d4/r5"), join(root, "r1"), join(root, "worktree")]);

    assert.equal(projectDirs(join(root, "gitfile-checkout.txt")), null);
    assert.equal(projectDirs(join(root, "missing")), null);
    assert.deepEqual(projectDirs(join(root, "r1")), [join(root, "r1")], "a folder that is a checkout is the only one");

    const many = join(t.home, "many");
    for (let i = 0; i < 205; i += 1) mkdirSync(join(many, `r${String(i).padStart(3, "0")}`, ".git"), { recursive: true });
    const dirs = projectDirs(many);
    assert.equal(dirs.length, 201);
    assert.equal(dirs[1], join(many, "r000"));
  } finally {
    t.cleanup();
  }
});

test("a file this client makes in a git checkout goes into .git/info/exclude, a tracked file is never written, and `git status` shows only the person's own", { skip: NEEDS_GIT }, async () => {
  const git = (dir, ...args) => spawnSync(REAL_GIT, ["-C", dir, "--no-optional-locks", ...args], { encoding: "utf8" });
  const prepare = (home) => {
    ownersFiles(home);
    mkdirSync(join(home, "work/acme"), { recursive: true });
    for (const rel of ["work/acme/app", "work/acme/libs/tools", "work/acme/ignoring"]) {
      mkdirSync(join(home, rel), { recursive: true });
      assert.equal(spawnSync(REAL_GIT, ["init", "-q", join(home, rel)], { encoding: "utf8" }).status, 0);
    }
    // `tools` tracks a project .omp/mcp.json: it is the repository's, shared with everyone who clones it, so it is not written.
    put(home, "work/acme/libs/tools/.omp/mcp.json", '{"mcpServers":{"team":{"type":"http","url":"https://team.example.test/mcp"}}}\n');
    git(join(home, "work/acme/libs/tools"), "add", ".omp/mcp.json");
    // `ignoring` ignores omp's folder already: nothing is added for it.
    put(home, "work/acme/ignoring/.gitignore", ".omp/\n");
    git(join(home, "work/acme/ignoring"), "add", ".gitignore");
  };
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    ctx.lines.length = 0;
    await mapFolder(ctx, home);
    const out = ctx.lines.join("\n");
    assert.match(out, /work\/acme\/libs\/tools\/\.omp\/mcp\.json is tracked by git, so acme-crm was not written there/);

    const app = join(home, "work/acme/app");
    const exclude = (dir) => read(home, `${dir}/.git/info/exclude`);
    assert.ok(exclude("work/acme/app").endsWith("\n/.omp/mcp.json\n"));
    assert.equal(git(app, "status", "--porcelain", "--untracked-files=all").stdout, "", "git status is as the person left it");

    const tools = join(home, "work/acme/libs/tools");
    assert.deepEqual(Object.keys(json(home, `work/acme/libs/tools/${PROJECT_FILE}`).mcpServers), ["team"], "the tracked file is left as the repository has it");
    assert.ok(!exclude("work/acme/libs/tools").includes("/.omp/mcp.json"), "a tracked file is not excluded");
    assert.equal(git(tools, "status", "--porcelain", "--untracked-files=all").stdout, "A  .omp/mcp.json\n", "git sees the file the person staged, as they staged it; nothing else");
    assertOtherAgentsUntouched(home);

    const ignoring = exclude("work/acme/ignoring");
    assert.ok(!ignoring.includes("/.omp/mcp.json"));
    assert.ok(!git(join(home, "work/acme/ignoring"), "status", "--porcelain", "--untracked-files=all").stdout.includes("mcp"));

    // Syncing again does not add lines twice.
    const settled = exclude("work/acme/app");
    await quietSync(ctx);
    assert.equal(exclude("work/acme/app"), settled);

    // Taking the connector away restores the exclude files and leaves the tracked file without it.
    relay.state.connectors = [];
    await quietSync(ctx);
    assert.equal(read(home, `work/acme/libs/tools/${PROJECT_FILE}`), '{"mcpServers":{"team":{"type":"http","url":"https://team.example.test/mcp"}}}\n');
    assert.ok(!exclude("work/acme/app").includes("mcp.json"));
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { git: true, prepare, connectors: [connector("acme-crm", ACME)] });
});

test("an earlier client's `vera-memory` and `vera-skills` are removed through its manifest on the next sync, and `memory` and `skills` are written", async () => {
  /** What 1.2 left behind: the same entries under the old names, in the file and in the manifest, as that client wrote them. */
  const downgrade = (home) => {
    const rename = { memory: "vera-memory", skills: "vera-skills" };
    const manifestPath = join(home, ".local/share/vera/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const entry of manifest.entries) {
      if (entry.kind !== "json") continue;
      const ops = entry.ops.filter((op) => op.op === "set" && op.path[0] === "mcpServers" && rename[op.path[1]]);
      if (ops.length === 0) continue;
      const tree = JSON.parse(readFileSync(entry.path, "utf8"));
      tree.mcpServers = Object.fromEntries(Object.entries(tree.mcpServers).map(([name, server]) => [rename[name] ?? name, server]));
      const text = `${JSON.stringify(tree, null, 2)}\n`;
      writeFileSync(entry.path, text);
      for (const op of ops) op.path[1] = rename[op.path[1]];
      entry.wrote = sha(text);
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  };
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    downgrade(home);
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["own-tool", "vera-skills"], "the fixture is what the earlier client wrote");

    ctx.lines.length = 0;
    await sync(ctx, {});
    assert.match(ctx.lines.join("\n"), /now named `memory` and `skills`/);
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["own-tool", "skills"]);
    assert.ok(!/vera-(memory|skills)/.test(readFileSync(join(home, ".local/share/vera/manifest.json"), "utf8")), "nothing of the old names is left in the manifest");
    assertOtherAgentsUntouched(home);

    // Once is enough: the next sync finds nothing to migrate.
    const settled = snapshot(home);
    await quietSync(ctx);
    const again = snapshot(home);
    for (const snap of [settled, again]) delete snap[".local/share/vera/state.json"];
    assert.deepEqual(again, settled);

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, {
    receives: { memory: true, skills: true, rules: true, connectors: false },
    // omp already has a memory backend of its own: its mcp.json held only `vera-skills`.
    prepare: (home) => {
      ownersFiles(home);
      put(home, ".omp/agent/config.yml", 'memory:\n  backend: "off"\n', 0o644);
    },
  });
});

test("omp keeps its own memory backend, and no `memory` server is written for it or into Claude Code's file", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    assert.ok(!existsSync(join(home, ".omp/agent/mcp.json")), "no stub, no skills server: nothing to put in mcp.json");
    assert.match(read(home, ".omp/agent/config.yml"), /memory:\n {2}backend: hindsight\n/, "omp's own backend is the one that is configured");
    assertOtherAgentsUntouched(home);
    install(ctx, { origin: relay.origin, key: KEY, receives: { memory: true, skills: true, rules: false }, agents: [{ name: "omp" }] });
    assert.deepEqual(Object.keys(json(home, ".omp/agent/mcp.json").mcpServers), ["skills"]);
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { receives: { memory: true, skills: false, rules: false, connectors: false }, prepare: (home) => { ownersFiles(home); rmSync(join(home, ".omp/agent/mcp.json")); } });
});

test("`vera folders`: the path must be a folder that exists, a client is a short name, and mapping or unmapping needs no network", async () => {
  await withMachine(async ({ relay, ctx, before, home }) => {
    await assert.rejects(() => foldersAdd(ctx, "acme", join(home, "work/acme")), /not connected/);
    await pair(ctx, relay);
    const asked = relay.connectorRequests().length;

    await assert.rejects(() => foldersAdd(ctx, "acme", join(home, "work/missing")), /is not a folder on this machine/);
    await assert.rejects(() => foldersAdd(ctx, "acme", join(home, ".claude.json")), /is not a folder on this machine/);
    await assert.rejects(() => foldersAdd(ctx, "Acme", join(home, "work/acme")), /Usage: vera folders add/);
    await assert.rejects(() => foldersAdd(ctx, "acme", undefined), /Usage: vera folders add/);
    await assert.rejects(() => foldersRemove(ctx, "acme", join(home, "work/acme")), /is not mapped to acme/);

    await mapFolder(ctx, home);
    ctx.lines.length = 0;
    await mapFolder(ctx, home);
    assert.match(ctx.lines.join("\n"), /is already mapped to acme/);
    await mapFolder(ctx, home, "work/other", "other");
    assert.deepEqual(json(home, ".config/vera/machine.json").folders, { acme: [join(home, "work/acme")], other: [join(home, "work/other")] });
    assert.equal(mode(home, ".config/vera/machine.json"), 0o600);
    assert.equal(relay.connectorRequests().length, asked, "mapping reconciles from what was fetched last: no request");
    assert.ok(existsSync(join(home, "work/acme/.omp/mcp.json")), "a list was cached by the pairing, so the entries appear at once");
    assert.ok(!existsSync(join(home, "work/other/site/.omp/mcp.json")), "that client's connector is another's");

    ctx.lines.length = 0;
    assert.equal(await main(["folders", "list"], ctx), 0);
    assert.deepEqual(ctx.lines, [`acme  ${join(home, "work/acme")}`, `other  ${join(home, "work/other")}`]);
    ctx.lines.length = 0;
    assert.equal(await main(["folders"], ctx), 0, "no subcommand is the usage");
    assert.match(ctx.lines.join("\n"), /vera folders add <client> <path>/);
    assert.equal(await main(["folders", "bogus"], ctx), 2);

    await foldersRemove(ctx, "acme", join(home, "work/acme"));
    await foldersRemove(ctx, "other", join(home, "work/other"));
    assert.equal(json(home, ".config/vera/machine.json").folders, undefined, "no mapping left, no key");
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  }, { connectors: [connector("acme-crm", ACME)] });
});

test("the wrapper command `auth-header` prints the bearer value omp wants; the headers form that only Claude Code used is gone", async () => {
  await withMachine(async ({ relay, ctx, home }) => {
    await pair(ctx, relay);
    const run = (command) => spawnSync(process.execPath, [join(HERE, "vera.mjs"), command], { encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(run("auth-header").stdout, `Bearer ${KEY}`);
    assert.equal(run("auth-headers").status, 2, "it is not a command any more");
    await disconnect(ctx, {});
    assert.equal(run("auth-header").status, 1, "a machine that is not connected prints nothing");
    assert.equal(run("auth-header").stdout, "");
  }, { connectors: [] });
});


const gitIn = (dir, ...args) => spawnSync(REAL_GIT, ["-C", dir, "--no-optional-locks", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
const commitIn = (dir, ...args) => gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args);
const countOf = (text, line) => text.split("\n").filter((one) => one === line).length;
const WORKTREES = { inside: "work/acme/.trees/inside", outside: "elsewhere/outside", locked: "work/acme/locked", gone: "work/acme/gone" };

/** A real repository at `work/acme/app` (the mapped folder holds it) with four linked worktrees: one under a dot-directory in the mapped folder, one outside it, one locked, and one whose directory was deleted without `git worktree prune`. */
function repoWithWorktrees(home) {
  ownersFiles(home);
  const app = join(home, "work/acme/app");
  mkdirSync(app, { recursive: true });
  assert.equal(gitIn(app, "init", "-q").status, 0);
  put(home, "work/acme/app/README.md", "app\n");
  gitIn(app, "add", "README.md");
  assert.equal(commitIn(app, "commit", "-q", "-m", "init").status, 0);
  for (const [name, rel] of Object.entries(WORKTREES)) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    assert.equal(gitIn(app, "worktree", "add", "-q", join(home, rel), "-b", name).status, 0);
  }
  assert.equal(gitIn(app, "worktree", "lock", join(home, WORKTREES.locked)).status, 0);
  rmSync(join(home, WORKTREES.gone), { recursive: true });
}

test("every worktree git reports for a mapped checkout gets the connectors, wherever it lives; a deleted one is never recreated, git status stays empty, and the shared exclude line is written once", { skip: NEEDS_GIT }, async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  const prepare = (home) => repoWithWorktrees(home);
  await withMachine(async ({ relay, ctx, before, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    const live = [join(home, "work/acme/app"), ...["inside", "outside", "locked"].map((name) => join(home, WORKTREES[name]))];
    const url = urlOf(relay, "acme-crm");
    for (const dir of live) {
      assert.equal(JSON.parse(readFileSync(join(dir, ".omp/mcp.json"), "utf8")).mcpServers["acme-crm"].url, url);
      assert.equal(gitIn(dir, "status", "--porcelain", "--untracked-files=all").stdout, "", `git status is empty in ${dir}`);
    }
    assert.ok(!existsSync(join(home, WORKTREES.gone)), "the deleted worktree's directory is not made again");
    assertOtherAgentsUntouched(home);
    const exclude = read(home, "work/acme/app/.git/info/exclude");
    assert.equal(countOf(exclude, "/.omp/mcp.json"), 1, "the line is in the shared exclude file exactly once");

    const settled = exclude;
    await quietSync(ctx);
    assert.equal(read(home, "work/acme/app/.git/info/exclude"), settled, "a second sync changes nothing");

    await foldersRemove(ctx, "acme", join(home, "work/acme"));
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before, "unmapping and disconnecting bring every file back to what it was before mapping");
  }, { git: true, prepare, connectors: [connector("acme-crm", ACME)] });
});

test("a worktree that is removed has its entries retired and nothing written at its old path, the shared exclude line stays for the others and goes with the last", { skip: NEEDS_GIT }, async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  let original;
  const prepare = (home) => {
    repoWithWorktrees(home);
    original = read(home, "work/acme/app/.git/info/exclude");
  };
  await withMachine(async ({ relay, ctx, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    const app = join(home, "work/acme/app");
    const exclude = () => read(home, "work/acme/app/.git/info/exclude");
    for (const dir of [app, join(home, WORKTREES.inside), join(home, WORKTREES.outside)]) {
      assert.ok(existsSync(join(dir, ".omp/mcp.json")), `${dir} has the project file`);
      assert.equal(gitIn(dir, "status", "--porcelain", "--untracked-files=all").stdout, "");
    }
    assert.equal(countOf(exclude(), "/.omp/mcp.json"), 1);

    const outside = join(home, WORKTREES.outside);
    assert.equal(gitIn(app, "worktree", "remove", "--force", outside).status, 0);
    await quietSync(ctx);
    assert.ok(!existsSync(outside), "nothing is written at the old path");
    assert.ok(!readFileSync(ctx.paths.manifest, "utf8").includes(outside), "its entries are retired");
    assert.ok(existsSync(join(home, WORKTREES.inside, ".omp/mcp.json")));
    assert.equal(countOf(exclude(), "/.omp/mcp.json"), 1, "the others still use the shared line");

    // The connector leaves the list: every place is retired, and the last one takes the shared lines out.
    relay.state.connectors = [];
    await quietSync(ctx);
    assert.equal(exclude(), original, "the last place going takes the lines out");
    assert.ok(!existsSync(join(home, WORKTREES.inside, ".omp/mcp.json")));
  }, { git: true, prepare, connectors: [connector("acme-crm", ACME)] });
});

test("worktrees outside the mapped folder come in through git alone, and the manifest of client 1.3.1 (an exclude entry keyed by checkout) is taken over and retires cleanly", { skip: NEEDS_GIT }, async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  let original;
  const prepare = (home) => {
    repoWithWorktrees(home);
    original = read(home, "work/acme/app/.git/info/exclude");
  };
  await withMachine(async ({ relay, ctx, home }) => {
    await pair(ctx, relay);
    const app = join(home, "work/acme/app");
    // Map only the main checkout's folder: the worktrees outside it still come in through git.
    await mapFolder(ctx, home, "work/acme/app");
    const manifestOf = () => JSON.parse(readFileSync(ctx.paths.manifest, "utf8"));
    const excludes = () => manifestOf().entries.filter((entry) => entry.id.startsWith("exclude:"));
    assert.equal(excludes().length, 1, "one entry per exclude file and path, not per worktree");
    assert.ok(existsSync(join(home, WORKTREES.outside, ".omp/mcp.json")));

    // Rewrite the entries the way 1.3.1 kept them: one per checkout, keyed by it.
    const manifest = manifestOf();
    for (const entry of manifest.entries.filter((one) => one.id.startsWith("exclude:"))) {
      entry.id = `exclude:${app}:${entry.rel}`;
      entry.project = app;
      delete entry.projects;
    }
    writeFileSync(ctx.paths.manifest, JSON.stringify(manifest, null, 2));
    await quietSync(ctx);
    assert.equal(countOf(read(home, "work/acme/app/.git/info/exclude"), "/.omp/mcp.json"), 1, "no second line for the worktrees");
    assert.equal(excludes().length, 1);

    // Unmapping retires the main checkout and every worktree it brought, and the old-style entry with them.
    await foldersRemove(ctx, "acme", app);
    assert.equal(read(home, "work/acme/app/.git/info/exclude"), original, "unmapping retires the 1.3.1 entry and every claim with it");
    assert.deepEqual(excludes(), []);
    assert.ok(!existsSync(join(home, WORKTREES.outside, ".omp/mcp.json")));
  }, { git: true, prepare, connectors: [connector("acme-crm", ACME)] });
});

test("connecting again keeps the folder mappings; only `vera disconnect` drops them", async () => {
  await withMachine(async ({ relay, ctx, home }) => {
    await pair(ctx, relay);
    await mapFolder(ctx, home);
    await pair(ctx, relay);
    assert.deepEqual(json(home, ".config/vera/machine.json").folders, { acme: [join(home, "work/acme")] });
    assert.ok(existsSync(join(home, "work/acme/.omp/mcp.json")), "the connectors are written again for the kept mapping");
    await disconnect(ctx, {});
    assert.ok(!existsSync(join(home, ".config/vera/machine.json")));
  }, { connectors: [connector("acme-crm", ACME)] });
});

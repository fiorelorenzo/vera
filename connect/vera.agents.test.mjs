// The configurer of omp, the one coding agent this client sets up, against a temporary HOME that holds the owner's own files: installing then disconnecting
// leaves every file byte-identical, installing twice changes nothing, and what the owner already has (a setting, a server of the same name) is never replaced.
// What an earlier client (before 1.7.0) wrote for Claude Code and Codex is removed once, and only that. Nothing here reaches this machine's real HOME, services or agents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLIENT_VERSION, connect, disconnect, disconnectLocal, install, main, status, sync } from "./vera.mjs";
import { KEY, TICKET, fakeRelay, makeRun, makeTestContext, put, skill, snapshot, tempHome } from "./testkit.mjs";

const ALL = { memory: true, skills: true, rules: true };
const text = (home, rel) => readFileSync(join(home, rel), "utf8");

/** The owner's files: comments, their own keys, no trailing newline in one. Claude Code's and Codex's are theirs, and stay as they are. */
function ownersFiles(home) {
  put(home, ".omp/agent/config.yml", "# my omp settings\ntheme:\n  dark: titanium\nskills:\n  customDirectories:\n    - /opt/team-skills\n  other: true\nmemory:\n  backend: \"off\"   # keep off for now\n", 0o644);
  put(home, ".omp/agent/AGENTS.md", "# Mine\n\nAlways be brief.");
  put(home, ".omp/agent/mcp.json", '{\n  "mcpServers": {\n    "own-tool": { "type": "http", "url": "http://127.0.0.1:1/mcp" }\n  }\n}\n');
  put(home, ".claude/CLAUDE.md", "@~/notes/mine.md\n");
  put(home, ".claude/settings.json", '{\n    "model": "opus",\n    "hooks": {\n        "SessionStart": [\n            { "hooks": [{ "type": "command", "command": "echo mine" }] }\n        ]\n    }\n}\n');
  put(home, ".claude/skills/on-every-machine/SKILL.md", "---\nname: on-every-machine\ndescription: Mine, not Vera's.\n---\nMy own.\n");
  put(home, ".claude.json", '{"numStartups":3,"mcpServers":{}}\n', 0o644);
  put(home, ".codex/config.toml", 'model = "gpt-5"\n\n[projects."/home/x/work"]\ntrust_level = "trusted"\n');
  put(home, ".codex/skills/.system/keep/SKILL.md", "system skill\n");
  put(home, ".codex/hooks.json", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo bye"}]}]}}');
}

/** The person's own Claude Code and Codex files, as `ownersFiles` writes them. */
const THEIR_FILES = {
  ".claude/CLAUDE.md": "@~/notes/mine.md\n",
  ".claude/settings.json": '{\n    "model": "opus",\n    "hooks": {\n        "SessionStart": [\n            { "hooks": [{ "type": "command", "command": "echo mine" }] }\n        ]\n    }\n}\n',
  ".claude/skills/on-every-machine/SKILL.md": "---\nname: on-every-machine\ndescription: Mine, not Vera's.\n---\nMy own.\n",
  ".claude.json": '{"numStartups":3,"mcpServers":{}}\n',
  ".codex/config.toml": 'model = "gpt-5"\n\n[projects."/home/x/work"]\ntrust_level = "trusted"\n',
  ".codex/skills/.system/keep/SKILL.md": "system skill\n",
  ".codex/hooks.json": '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo bye"}]}]}}',
};

async function withMachine(fn, { prepare = ownersFiles, relay: relayOptions } = {}) {
  const t = tempHome();
  const relay = await fakeRelay(relayOptions);
  prepare(t.home);
  const calls = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(null, calls) });
  const before = snapshot(t.home);
  try {
    await fn({ t, relay, ctx, calls, before });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("a full connection configures omp only, and disconnecting leaves every file byte-identical", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const home = t.home;

    // omp: the skills folder joins the owner's list, memory goes to the relay, the import and the hook are in.
    const config = text(home, ".omp/agent/config.yml");
    assert.match(config, /# my omp settings\ntheme:\n {2}dark: titanium\n/);
    assert.match(config, /customDirectories:\n {4}- \/opt\/team-skills\n {4}- \/.*\.local\/share\/vera\/current\/skills\n {2}other: true\n/);
    assert.match(config, /memory:\n {2}backend: hindsight\n/);
    assert.match(config, new RegExp(`hindsight:\\n {2}apiUrl: ${relay.origin}/api/machines/remote/memory\\n {2}apiToken: ${KEY}\\n {2}bankId: default\\n {2}scoping: per-project-tagged\\n`));
    assert.equal(lstatSync(join(home, ".omp/agent/config.yml")).mode & 0o777, 0o600);
    assert.match(text(home, ".omp/agent/AGENTS.md"), /^# Mine\n\nAlways be brief\.\n\n<!-- vera:begin -->\n@~\/\.local\/share\/vera\/current\/rules\.md\n<!-- vera:end -->\n$/);
    const omp = JSON.parse(text(home, ".omp/agent/mcp.json"));
    assert.equal(omp.mcpServers["own-tool"].url, "http://127.0.0.1:1/mcp");
    assert.equal(omp.mcpServers.skills.url, `${relay.origin}/api/machines/remote/skills/mcp`);
    assert.equal(omp.mcpServers.skills.headers["x-vera-agent"], "omp");
    assert.deepEqual(Object.keys(omp.mcpServers), ["own-tool", "skills"], "omp keeps its own memory backend: no `memory` server is written");
    assert.ok(!JSON.stringify(omp).includes(KEY), "the key is read from the key file, never written into mcp.json");
    assert.match(text(home, ".omp/agent/hooks/post/vera-sync.js"), /session_start/);

    // Claude Code and Codex are on this machine and are the person's: not one of their files is touched, and no file or link is made in their folders.
    for (const [rel, content] of Object.entries(THEIR_FILES)) assert.equal(text(home, rel), content, rel);
    assert.ok(!existsSync(join(home, ".claude/hooks")) && !existsSync(join(home, ".codex/hooks")) && !existsSync(join(home, ".codex/AGENTS.md")));
    assert.ok(!lstatSync(join(home, ".claude/skills/on-every-machine")).isSymbolicLink());
    assert.ok(!existsSync(join(home, ".claude/skills/using-notes")) && !existsSync(join(home, ".codex/skills/using-notes")));

    // The head heard what was found and configured.
    const last = relay.statuses().at(-1);
    assert.deepEqual(last.agents.map((a) => a.name), ["omp"]);
    assert.deepEqual(last.agents[0].configured, { ...ALL, connectors: false });

    // A timer was asked for.
    assert.ok(ctx.run.calls.some((c) => c.join(" ") === "systemctl --user enable --now vera-sync.timer"));

    // Installing again changes nothing at all.
    const settled = snapshot(home);
    ctx.run.calls.length = 0;
    assert.equal(await main(["install"], ctx), 0);
    const again = snapshot(home);
    // The one thing that moves is the state file's time of the last sync (a quiet sync follows the install).
    delete settled[".local/share/vera/state.json"];
    delete again[".local/share/vera/state.json"];
    assert.deepEqual(again, settled);

    // Disconnecting puts every file back byte for byte, and removes what the client made.
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(relay.statuses().at(-1), { disconnected: true });
    assert.ok(ctx.run.calls.some((c) => c.join(" ") === "systemctl --user disable --now vera-sync.timer"));
  });
});

test("an omp setting the person already has is reported and left alone, unless --force", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const config = text(t.home, ".omp/agent/config.yml");
    assert.match(config, /memory:\n {2}backend: "off" {3}# keep off for now\n/, "their line is untouched");
    assert.doesNotMatch(config, /apiToken/, "nothing of the memory setup was half-written");
    assert.match(ctx.lines.join("\n"), /memory\.backend is already "off".*--force/s);
    assert.equal(relay.statuses().at(-1).agents.find((a) => a.name === "omp").configured.memory, false);
    assert.equal(await main(["install", "--force"], ctx), 0);
    assert.match(text(t.home, ".omp/agent/config.yml"), /memory:\n {2}backend: hindsight\n/);
    assert.match(text(t.home, ".omp/agent/config.yml"), new RegExp(`apiToken: ${KEY}`));
    await disconnect(ctx, {});
    assert.deepEqual(snapshot(t.home), before);
  });
});

test("a secret goes into a file that is already wider than 0600 through a temp file that was 0600 from the start, never through a planted link", async () => {
  const t = tempHome();
  try {
    put(t.home, ".omp/agent/config.yml", "theme: x\n", 0o644);
    put(t.home, "victim.txt", "mine\n", 0o644);
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    // Someone left a link where the temp file of the write goes: the write must replace it, not write the key through it.
    symlinkSync(join(t.home, "victim.txt"), join(t.home, `.omp/agent/.config.yml.vera-${process.pid}`));
    install(ctx, { origin: "https://v.example.test", key: KEY, receives: ALL, agents: [{ name: "omp" }] });
    assert.equal(text(t.home, "victim.txt"), "mine\n");
    assert.match(text(t.home, ".omp/agent/config.yml"), new RegExp(`apiToken: ${KEY}`));
    assert.equal(lstatSync(join(t.home, ".omp/agent/config.yml")).mode & 0o777, 0o600);
    const manifest = JSON.parse(text(t.home, ".local/share/vera/manifest.json"));
    assert.equal(manifest.entries.find((e) => e.id === "omp:config").mode.was, 0o644, "the old mode is recorded before the key is written");
    await disconnectLocal(ctx);
    assert.equal(lstatSync(join(t.home, ".omp/agent/config.yml")).mode & 0o777, 0o644);
  } finally {
    t.cleanup();
  }
});

test("a JSON file the person edited after install gets only the client's keys removed, with their formatting kept", async () => {
  const t = tempHome();
  try {
    const original = '{\n\t"theme": "x",\n\t"mcpServers": {\n\t\t"own-tool": { "url": "http://127.0.0.1:1/mcp" }\n\t}\n}\n';
    put(t.home, ".omp/agent/mcp.json", original);
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    install(ctx, { origin: "https://v.example.test", key: KEY, receives: ALL, agents: [{ name: "omp" }] });
    // They add a key by hand in their own style, after ours.
    const installed = text(t.home, ".omp/agent/mcp.json");
    assert.match(installed, /\t\t"skills": \{/, "a server is added in the file's own indentation");
    const edited = installed.replace('"theme": "x",', '"theme": "x",\n\t"extra": 1,');
    writeFileSync(join(t.home, ".omp/agent/mcp.json"), edited);
    await disconnectLocal(ctx);
    assert.equal(text(t.home, ".omp/agent/mcp.json"), original.replace('"theme": "x",', '"theme": "x",\n\t"extra": 1,'));
  } finally {
    t.cleanup();
  }
});

test("a server is removed from the middle of an object without touching the rest of the text", async () => {
  const t = tempHome();
  try {
    put(t.home, ".omp/agent/mcp.json", '{ "mcpServers": { "a": {"url":"u"} }, "n": 1 }');
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    install(ctx, { origin: "https://v.example.test", key: KEY, receives: ALL, agents: [{ name: "omp" }] });
    const installed = text(t.home, ".omp/agent/mcp.json");
    writeFileSync(join(t.home, ".omp/agent/mcp.json"), installed.replace('"n": 1', '"n": 2'));
    await disconnectLocal(ctx);
    assert.equal(text(t.home, ".omp/agent/mcp.json"), '{ "mcpServers": { "a": {"url":"u"} }, "n": 2 }');
  } finally {
    t.cleanup();
  }
});

test("a bundle that names a skill twice writes the first and reports the second, and the counts are of what was written", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    relay.state.bundle = { skills: [skill("dup", "product", "From the product."), skill("dup", "authored", "From the library."), skill("solo")], rules: { profile: "", rules: "", writing: "", notes: "" } };
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const file = join(t.home, ".local/share/vera/current/skills/dup/SKILL.md");
    assert.match(text(t.home, ".local/share/vera/current/skills/dup/SKILL.md"), /From the product\./);
    assert.ok(!text(t.home, ".local/share/vera/current/skills/dup/SKILL.md").includes("From the library."));
    assert.match(ctx.lines.join("\n"), /Skipped dup: .*already/);
    assert.deepEqual(relay.statuses().at(-1).skills, { authored: 1, agent: 0, learned: 0, vendored: 0, product: 1, team: 0 });
    void file;
    await disconnectLocal(ctx);
  }, { prepare: () => {} });
});

test("two syncs in a row keep working when the bundle reports what it left out", async () => {
  await withMachine(async ({ relay, ctx }) => {
    relay.state.skipped = [{ name: "x", origin: "authored", reason: "the product has a skill of that name" }];
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.match(ctx.lines.join("\n"), /Left out by Vera: x \(the product has a skill of that name\)/);
    await disconnectLocal(ctx);
  }, { prepare: () => {} });
});

test("the tree is written read-only and `current` is a link that moves in one step", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const current = join(t.home, ".local/share/vera/current");
    const tree = readlinkSync(current);
    assert.match(tree, /^tree\.[0-9a-f]{12}$/);
    const file = join(current, "skills/using-notes/SKILL.md");
    assert.equal(lstatSync(file).mode & 0o777, 0o444);
    assert.equal(lstatSync(join(current, "skills/using-notes")).mode & 0o777, 0o555);
    assert.equal(lstatSync(join(current, "skills/using-notes/references")).mode & 0o777, 0o555);
    assert.throws(() => writeFileSync(file, "x"), /EACCES|EPERM/);
    assert.equal(lstatSync(join(current, "skills/using-notes/scripts/run.sh")).mode & 0o777, 0o555, "a script keeps its executable bit");
    assert.equal(lstatSync(join(current, "skills/using-notes/notes.md")).mode & 0o777, 0o444);
    assert.equal(readFileSync(join(current, "skills/using-notes/logo.bin")).toString("hex"), "fffe0001");
    assert.equal(lstatSync(join(t.home, ".config/vera/machine.json")).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(t.home, ".config/vera")).mode & 0o777, 0o700);
    assert.equal(JSON.parse(text(t.home, ".config/vera/machine.json")).key, KEY);

    // A change in Vera: a new tree, the old one gone, the links of the agents follow.
    relay.state.bundle = { skills: [skill("using-notes", "product"), skill("fresh-one", "agent")], rules: { profile: "", rules: "Rule two.", writing: "", notes: "" } };
    const result = await sync(ctx, {});
    assert.equal(result.changed, true);
    assert.notEqual(readlinkSync(current), tree);
    assert.ok(!existsSync(join(t.home, ".local/share/vera", tree)), "the old tree is removed");
    assert.ok(existsSync(join(current, "skills/fresh-one/SKILL.md")), "omp reads the new tree through its customDirectories entry");
    assert.ok(!existsSync(join(current, "skills/on-every-machine")), "a skill that left is not in the new tree");
    assert.match(readFileSync(join(current, "rules.md"), "utf8"), /Rule two\./);
    const body = relay.statuses().at(-1);
    assert.deepEqual(body.skills, { authored: 0, agent: 1, learned: 0, vendored: 0, product: 1, team: 0 });
    assert.equal(body.revision, relay.state.library, "the revision reported is the library's head commit, not the tree's name");
    assert.equal(body.clientVersion, CLIENT_VERSION);
    await disconnectLocal(ctx);
  }, { prepare: (home) => { mkdirSync(join(home, ".omp/agent"), { recursive: true }); } });
});

test("a second sync with the same ETag asks conditionally and writes nothing", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const settled = snapshot(t.home);
    const before = relay.bundleRequests().length;
    const result = await sync(ctx, {});
    assert.equal(result.changed, false);
    const requests = relay.bundleRequests();
    assert.equal(requests.length, before + 1);
    assert.match(requests.at(-1).headers["if-none-match"], /^"[0-9a-f]{64}"$/);
    const settledAfter = snapshot(t.home);
    // Only the state file's last sync time moves; nothing of the tree, the agents' files or the manifest.
    delete settled[".local/share/vera/state.json"];
    delete settledAfter[".local/share/vera/state.json"];
    assert.deepEqual(settledAfter, settled);
    assert.ok(relay.statuses().length >= 2, "an unchanged sync still reports");
  }, { prepare: (home) => { mkdirSync(join(home, ".omp/agent"), { recursive: true }); } });
});

test("a 401 undoes everything this client set up, and the owner's files are as they were", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    relay.state.revoked = true;
    const result = await sync(ctx, {});
    assert.equal(result.disconnected, true);
    assert.deepEqual(snapshot(t.home), before);
    assert.match(ctx.lines.join("\n"), /disconnected in Vera/);
    assert.deepEqual(relay.statuses().at(-1), { disconnected: true }, "Vera is told the files are gone, with the key it just revoked");
  });
});

test("an ended key says in one sentence what to do, and removes nothing", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const connected = snapshot(t.home);
    relay.state.ended = "This machine's key ended after 90 days without use: pair the machine again, from Connections, Machines in Vera.";
    await assert.rejects(sync(ctx, {}), { message: relay.state.ended });
    /* The hook and the timer sync quietly: they neither fail nor remove anything, and say the sentence once a day each. */
    const said = () => ctx.errLines.filter((line) => line === `vera: ${relay.state.ended}`).length;
    assert.equal((await sync(ctx, { quiet: true })).disconnected, undefined);
    await sync(ctx, { quiet: true });
    assert.equal(said(), 1);
    ctx.env.VERA_SYNC_SESSION = "1";
    await sync(ctx, { quiet: true });
    await sync(ctx, { quiet: true });
    delete ctx.env.VERA_SYNC_SESSION;
    assert.equal(said(), 2);
    assert.deepEqual(Object.keys(snapshot(t.home)), Object.keys(connected), "no file is removed or added");
  });
});

test("the session hook shows what a quiet sync says, and an earlier client's hook is brought up to date", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const path = join(t.home, ".omp/agent/hooks/post/vera-sync.js");
    /* As an earlier client left it: its own text, recorded as its own. */
    const earlier = "export default function () {}\n";
    writeFileSync(path, earlier);
    const manifest = JSON.parse(readFileSync(ctx.paths.manifest, "utf8"));
    manifest.entries.find((entry) => entry.id === "omp:hook").sha256 = createHash("sha256").update(earlier).digest("hex");
    writeFileSync(ctx.paths.manifest, JSON.stringify(manifest));
    await sync(ctx, {});
    /* The wrapper `connect.sh` writes, stood in for by one that only says. */
    put(t.home, ".local/bin/vera", '#!/bin/sh\necho "(node) a warning" >&2\necho "vera: pair the machine again" >&2\n', 0o755);
    const hooks = {};
    (await import(`${pathToFileURL(path).href}?${Date.now()}`)).default({ on: (event, handle) => (hooks[event] = handle) });
    const notices = [];
    await hooks.session_start({}, { ui: { notify: (text, type) => notices.push([text, type]) } });
    assert.deepEqual(notices, [["vera: pair the machine again", "warning"]]);
  }, { prepare: (home) => mkdirSync(join(home, ".omp/agent"), { recursive: true }) });
});

test("an install that is not for a machine without agents still connects, and says so", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.match(ctx.lines.join("\n"), /No coding agents found here yet/);
    assert.ok(existsSync(join(t.home, ".local/share/vera/current/rules.md")));
    await disconnectLocal(ctx);
    assert.ok(!existsSync(join(t.home, ".local")), "the directories this client made are removed with it");
  }, { prepare: () => {} });
});

/** `install` on its own, for omp's files, with no relay. */
async function installOnly(files, { receives = ALL, force = true } = {}) {
  const t = tempHome();
  try {
    for (const [rel, content] of Object.entries(files)) put(t.home, rel, content, 0o644);
    mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    const before = snapshot(t.home);
    const result = install(ctx, { origin: "https://v.example.test", key: KEY, receives, agents: [{ name: "omp" }], force });
    const after = snapshot(t.home);
    const again = install(ctx, { origin: "https://v.example.test", key: KEY, receives, agents: [{ name: "omp" }], force });
    assert.deepEqual(snapshot(t.home), after, "installing twice is a no-op");
    await disconnectLocal(ctx);
    assert.deepEqual(snapshot(t.home), before, "install then disconnect is byte-identical");
    return { result, again, home: t.home, after, ctx };
  } finally {
    t.cleanup();
  }
}

for (const [name, config] of [
  ["a missing file", null],
  ["an empty list", "skills:\n  customDirectories: []\n"],
  ["a list at the key's own indentation", "skills:\n  customDirectories:\n  - /a\n  - /b\n"],
  ["a file with no trailing newline", "skills:\n  customDirectories:\n    - /a"],
  ["a comment after a block", "skills:\n  customDirectories:\n    - /a\n# end of skills\nother: 1\n"],
  ["a null block and a scalar to replace (forced)", "skills: ~\nmemory:\n  backend: off # for now\nhindsight:\n  apiUrl: http://localhost:8888\n"],
]) {
  test(`omp's config.yml with ${name}: installing twice is a no-op and the undo is byte-identical`, async () => {
    const { after } = await installOnly(config === null ? {} : { ".omp/agent/config.yml": config });
    assert.ok(Object.keys(after).some((k) => k.endsWith(".omp/agent/config.yml")));
  });
}

test("omp's config.yml patches read as the text they should", async () => {
  const run = async (config) => {
    const t = tempHome();
    try {
      if (config !== null) put(t.home, ".omp/agent/config.yml", config, 0o644);
      mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
      const ctx = makeTestContext({ home: t.home, bin: t.bin });
      install(ctx, { origin: "https://v.example.test", key: KEY, receives: { memory: false, skills: true, rules: false }, agents: [{ name: "omp" }] });
      return text(t.home, ".omp/agent/config.yml");
    } finally {
      t.cleanup();
    }
  };
  const dir = /\/.*\/\.local\/share\/vera\/current\/skills/;
  assert.match(await run(null), new RegExp(`^skills:\\n {2}customDirectories:\\n {4}- ${dir.source}\\n$`));
  assert.match(await run("skills:\n  customDirectories: []\n"), new RegExp(`^skills:\\n {2}customDirectories:\\n {4}- ${dir.source}\\n$`));
  assert.match(await run("skills:\n  customDirectories:\n  - /a\n  - /b\n"), new RegExp(`^skills:\\n {2}customDirectories:\\n {2}- /a\\n {2}- /b\\n {2}- ${dir.source}\\n$`));
  assert.match(await run("skills:\n  customDirectories:\n    - /a"), new RegExp(`^skills:\\n {2}customDirectories:\\n {4}- /a\\n {4}- ${dir.source}$`));
  assert.match(await run("skills:\n  customDirectories:\n    - /a\n# end\nother: 1\n"), new RegExp(`- /a\\n {4}- ${dir.source}\\n# end\\nother: 1\\n$`));
  assert.match(await run("skills: ~\nother: 1\n"), new RegExp(`^skills:\\n {2}customDirectories:\\n {4}- ${dir.source}\\nother: 1\\n$`));
});

test("a config.yml in a form this client does not edit is left untouched and the note says why", async () => {
  for (const config of ["skills: { customDirectories: [/a] }\n", "skills:\r\n  customDirectories: []\r\n", "skills:\n  customDirectories: [/a, /b]\n"]) {
    const { result, after } = await installOnly({ ".omp/agent/config.yml": config }, { receives: { memory: false, skills: true, rules: false } });
    assert.equal(result.agents.omp.configured.skills, false);
    assert.match(result.notes.join("\n"), /config\.yml: /);
    void after;
  }
});

test("a server the owner already has under the same name is never replaced", async () => {
  const mine = '{"mcpServers":{"skills":{"type":"http","url":"https://mine.example.test/mcp"}}}\n';
  const { result } = await installOnly({ ".omp/agent/mcp.json": mine });
  assert.match(result.notes.join("\n"), /mcpServers\.skills already exists and is not this client's/);
});

test("omp's JSON file, when the owner's is invalid, is left alone", async () => {
  const { result } = await installOnly({ ".omp/agent/mcp.json": "{ not json" });
  assert.match(result.notes.join("\n"), /not valid JSON/);
});

test("a file the owner changed after install keeps their change when the client's part is removed", async () => {
  const t = tempHome();
  try {
    put(t.home, ".omp/agent/mcp.json", '{"theme":"x"}\n');
    put(t.home, ".omp/agent/AGENTS.md", "mine\n");
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    install(ctx, { origin: "https://v.example.test", key: KEY, receives: ALL, agents: [{ name: "omp" }] });
    // The owner adds their own key and their own line afterwards.
    const settings = JSON.parse(text(t.home, ".omp/agent/mcp.json"));
    settings.extra = "dark";
    writeFileSync(join(t.home, ".omp/agent/mcp.json"), `${JSON.stringify(settings)}\n`);
    writeFileSync(join(t.home, ".omp/agent/AGENTS.md"), text(t.home, ".omp/agent/AGENTS.md").replace("mine\n", "mine, edited\nnew line\n"));
    await disconnectLocal(ctx);
    assert.deepEqual(JSON.parse(text(t.home, ".omp/agent/mcp.json")), { theme: "x", extra: "dark" });
    assert.equal(text(t.home, ".omp/agent/AGENTS.md"), "mine, edited\nnew line\n");
  } finally {
    t.cleanup();
  }
});

test("status says what is set up, and a machine that is not connected says so", async () => {
  await withMachine(async ({ relay, ctx }) => {
    status(ctx);
    assert.equal(ctx.lines.at(-1), "Not connected.");
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    ctx.lines.length = 0;
    status(ctx);
    assert.match(ctx.lines.join("\n"), /Connected to http:\/\/127\.0\.0\.1:\d+ as "desk"/);
    assert.match(ctx.lines.join("\n"), /Skills: 1 authored, 0 agent, 0 learned, 0 vendored, 1 product, 0 team\./);
    assert.match(ctx.lines.join("\n"), /omp: memory, skills, rules/);
    await disconnectLocal(ctx);
  }, { prepare: (home) => { mkdirSync(join(home, ".omp/agent"), { recursive: true }); } });
});

test("what the person did not tick at pairing is not set up", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.ok(!existsSync(join(t.home, ".omp/agent/AGENTS.md")));
    assert.ok(!existsSync(join(t.home, ".omp/agent/mcp.json")));
    assert.deepEqual(relay.statuses().at(-1).agents[0].configured, { memory: true, skills: false, rules: false, connectors: false });
    await disconnectLocal(ctx);
  }, { prepare: (home) => { mkdirSync(join(home, ".omp/agent"), { recursive: true }); }, relay: { receives: { memory: true, skills: false, rules: false } } });
});
;


// ----- what client 1.6 and earlier wrote for Claude Code and Codex ----------------------------------------------------

const sha = (data) => createHash("sha256").update(data).digest("hex");
const b64 = (data) => Buffer.from(data).toString("base64");

/**
 * Lays out, over a connected machine, what an earlier client left in Claude Code's and Codex's files, with the manifest entries it recorded for them, next to what is
 * the person's own (their lines in the same files, a hook of theirs, a skill directory of theirs). Answers what each file must hold once only the client's part is gone.
 */
function layOutEarlierClient(home) {
  const abs = (rel) => join(home, rel);
  const manifestPath = abs(".local/share/vera/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entries = [];
  const expected = {};

  // Claude Code's rules: an import block after the person's own line.
  const mine = "@~/notes/mine.md\n";
  put(home, ".claude/CLAUDE.md", `${mine}\n<!-- vera:begin -->\n@~/.local/share/vera/current/rules.md\n<!-- vera:end -->\n`);
  entries.push({ id: "claude:rules", agent: "claude", kind: "text", path: abs(".claude/CLAUDE.md"), created: false, ops: [{ block: true, lead: "\n" }] });
  expected[".claude/CLAUDE.md"] = mine;

  // ~/.claude.json exactly as the client wrote it: its original bytes come back.
  const claudeJson = THEIR_FILES[".claude.json"];
  const written = '{"numStartups":3,"mcpServers":{"memory":{"type":"http","url":"https://v.example.test/memory","headers":{"Authorization":"Bearer x"}}}}\n';
  put(home, ".claude.json", written, 0o600);
  entries.push({ id: `json:${abs(".claude.json")}`, agent: "claude", kind: "json", path: abs(".claude.json"), original: b64(claudeJson), wrote: sha(written), mode: { was: 0o644 }, ops: [{ op: "set", path: ["mcpServers", "memory"], createdLevels: 0 }] });
  expected[".claude.json"] = claudeJson;

  // settings.json after the person added a key of their own: only the client's hook is cut out, their layout stays.
  const settings = THEIR_FILES[".claude/settings.json"];
  const hook = "vera' sync --quiet >/dev/null 2>&1 || true";
  const edited = settings.replace('"model": "opus",', '"model": "opus",\n    "theme": "mine-later",').replace('echo mine" }] }', `echo mine" }] },\n            { "hooks": [{ "type": "command", "command": ${JSON.stringify(hook)} }] }`);
  put(home, ".claude/settings.json", edited);
  entries.push({ id: `json:${abs(".claude/settings.json")}`, agent: "claude", kind: "json", path: abs(".claude/settings.json"), original: b64(settings), wrote: sha("an earlier text"), ops: [{ op: "hook", event: "SessionStart", command: hook, createdHooks: false, createdEvent: false }] });
  expected[".claude/settings.json"] = settings.replace('"model": "opus",', '"model": "opus",\n    "theme": "mine-later",');

  // Codex's config.toml: two tables of the client's, and one the person added after them.
  const own = THEIR_FILES[".codex/config.toml"];
  const table = (name) => `\n[mcp_servers.${name}]\nurl = "https://v.example.test/${name}"\nhttp_headers = { Authorization = "Bearer x" }\n`;
  const theirs = '\n[mcp_servers.mine]\nurl = "https://mine.example.test/mcp"\n';
  put(home, ".codex/config.toml", own + table("memory") + table("skills") + theirs, 0o600);
  for (const name of ["memory", "skills"]) entries.push({ id: `codex:mcp:${name}`, agent: "codex", kind: "text", path: abs(".codex/config.toml"), created: false, ops: [{ insert: table(name) }], server: name, ...(name === "memory" ? { mode: { was: 0o644 } } : {}) });
  expected[".codex/config.toml"] = own + theirs;

  // A link into Vera's tree among the person's own skill directories, and a hook file in a directory the client made.
  symlinkSync(join(home, ".local/share/vera/current/skills/using-notes"), abs(".claude/skills/using-notes"));
  entries.push({ id: "claude:skill:using-notes", agent: "claude", kind: "symlink", path: abs(".claude/skills/using-notes"), target: join(home, ".local/share/vera/current/skills/using-notes") });
  put(home, ".claude/hooks/mine.sh", "#!/bin/sh\necho mine\n", 0o755);
  const copy = "#!/bin/sh\necho vera\n";
  put(home, ".claude/hooks/ui-render-reminder.sh", copy, 0o755);
  entries.push({ id: "claude:hook:ui-render-reminder.sh", agent: "claude", kind: "file", path: abs(".claude/hooks/ui-render-reminder.sh"), sha256: sha(copy) });
  put(home, ".codex/hooks/gmail-format-guard.py", copy, 0o755);
  entries.push({ id: `dir:${abs(".codex/hooks")}`, agent: "codex", kind: "dir", path: abs(".codex/hooks") });
  entries.push({ id: "codex:hook:gmail-format-guard.py", agent: "codex", kind: "file", path: abs(".codex/hooks/gmail-format-guard.py"), sha256: sha(copy) });

  manifest.entries.push(...entries);
  manifest.agents.claude = { version: "2.1.0", configured: { memory: true, skills: true, rules: true, connectors: false } };
  manifest.agents.codex = { configured: { memory: true, skills: true, rules: true, connectors: false } };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return expected;
}

/** What the person had in Claude Code's and Codex's folders must still be there, apart from the files `expected` says the client's part left. */
function assertOnlyTheClientsPartIsGone(home, expected) {
  for (const [rel, content] of Object.entries(expected)) assert.equal(text(home, rel), content, rel);
  assert.equal(lstatSync(join(home, ".claude.json")).mode & 0o777, 0o644, "the file's own mode is back");
  assert.equal(text(home, ".claude/hooks/mine.sh"), "#!/bin/sh\necho mine\n", "the person's own hook");
  assert.equal(text(home, ".claude/skills/on-every-machine/SKILL.md"), THEIR_FILES[".claude/skills/on-every-machine/SKILL.md"], "the person's own skill");
  assert.equal(text(home, ".codex/skills/.system/keep/SKILL.md"), THEIR_FILES[".codex/skills/.system/keep/SKILL.md"]);
  assert.equal(text(home, ".codex/hooks.json"), THEIR_FILES[".codex/hooks.json"]);
  assert.ok(!existsSync(join(home, ".claude/skills/using-notes")), "the link into Vera's tree is gone");
  assert.ok(!existsSync(join(home, ".claude/hooks/ui-render-reminder.sh")), "the copy of the client's hook is gone");
  assert.ok(!existsSync(join(home, ".codex/hooks")), "the directory the client made for its hook went with it");
}

const manifestOf = (home) => JSON.parse(text(home, ".local/share/vera/manifest.json"));

test("the next sync takes out of Claude Code and Codex only what an earlier client wrote there, once, and never the person's own entries", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const home = t.home;
    const expected = layOutEarlierClient(home);

    ctx.lines.length = 0;
    await sync(ctx, {});
    assert.ok(ctx.lines.some((line) => /Vera sets up omp only now: what this client wrote in Claude Code and Codex was removed/.test(line)));
    assertOnlyTheClientsPartIsGone(home, expected);
    const manifest = manifestOf(home);
    assert.deepEqual(manifest.entries.filter((entry) => entry.agent === "claude" || entry.agent === "codex"), [], "nothing is recorded for them any more");
    assert.deepEqual(Object.keys(manifest.agents), ["omp"]);
    assert.deepEqual(relay.statuses().at(-1).agents.map((a) => a.name), ["omp"]);

    // Once: the next sync says nothing about it and changes nothing.
    const settled = snapshot(home);
    ctx.lines.length = 0;
    await sync(ctx, {});
    assert.ok(!ctx.lines.some((line) => /Claude Code/.test(line)));
    const again = snapshot(home);
    for (const snap of [settled, again]) delete snap[".local/share/vera/state.json"];
    assert.deepEqual(again, settled);

    // omp is still set up, and disconnecting leaves the person's files as the cleanup left them.
    assert.match(text(home, ".omp/agent/config.yml"), /backend: hindsight/);
    await disconnect(ctx, {});
    assertOnlyTheClientsPartIsGone(home, expected);
    assert.equal(text(home, ".omp/agent/AGENTS.md"), "# Mine\n\nAlways be brief.");
  });
});

test("`vera install` takes the same earlier entries out, and an entry the person already took out by hand is not an error", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const home = t.home;
    const expected = layOutEarlierClient(home);
    // They deleted the client's rules block and its link themselves.
    put(home, ".claude/CLAUDE.md", "@~/notes/mine.md\n");
    rmSync(join(home, ".claude/skills/using-notes"));

    assert.equal(await main(["install"], ctx), 0);
    assertOnlyTheClientsPartIsGone(home, expected);
    assert.deepEqual(manifestOf(home).entries.filter((entry) => entry.agent === "claude" || entry.agent === "codex"), []);
  });
});

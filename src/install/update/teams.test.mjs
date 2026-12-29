import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { prepareChange } from "../../services/settings/changes.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import {
  TEAMS_REFUSAL,
  knowsTeams,
  markTeamsOn,
  teamsRefusal,
  teamsRefusalOf,
  teamsWereOn,
} from "./teams.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A state directory whose last update replaced a release with this compose file, or no update at all. */
function state(composeText) {
  const dir = mkdtempSync(join(tmpdir(), "teams-"));
  if (composeText !== undefined) {
    const previous = join(dir, "update/previous");
    mkdirSync(join(previous, "product/deploy/compose"), { recursive: true });
    writeFileSync(join(previous, "release.json"), "{}");
    writeFileSync(
      join(previous, "product/deploy/compose/compose.yml"),
      composeText,
    );
  }
  return dir;
}

test("teams wait for the release a rollback goes back to to know person accounts and team shares", () => {
  const older = state("name: vera\nservices: {}\n");
  const half = state("name: vera\nx-vera-knows: [person-accounts]\n");
  /* It writes `teamId` and has none of what moves it: a team it closes leaves projects nobody can open. */
  const readers = state("name: vera\nx-vera-knows: [person-accounts, team-shares, team-projects]\n");
  const knowing = state(
    "name: vera\nx-vera-knows: [person-accounts, team-shares, team-projects, team-owns]\n",
  );
  const fresh = state();
  try {
    assert.equal(teamsRefusal(older, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(half, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(readers, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(knowing, { ownVera: true }), null);
    assert.equal(teamsRefusal(fresh, { ownVera: true }), null);
    /* and, until people of a team have a Vera of their own, everywhere */
    assert.equal(teamsRefusal(knowing), TEAMS_REFUSAL);
  } finally {
    for (const dir of [older, half, readers, knowing, fresh])
      rmSync(dir, { recursive: true, force: true });
  }
});

test("this release says it knows what teams write, and that it gives a person of a team their own Vera", () => {
  assert.equal(knowsTeams(repo), true);
  const compose = readFileSync(join(repo, "deploy/compose/compose.yml"), "utf8");
  assert.ok(parse(compose, { merge: true })["x-vera-knows"].includes("own-vera"));
});

test("the loader and Settings refuse a tenant file that turns teams on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teams-tenant-"));
  const was = process.env.VERA_STATE;
  process.env.VERA_STATE = dir;
  try {
    const text = readFileSync(
      join(repo, "examples/tenants/example/tenant.yaml"),
      "utf8",
    );
    const tenant = parse(text);
    const on = stringify({
      ...tenant,
      features: { ...tenant.features, teams: true },
    });
    writeFileSync(join(dir, "tenant.yaml"), on);
    assert.throws(
      () => loadTenant(dir),
      (err) => err.message.endsWith(TEAMS_REFUSAL),
    );
    await assert.rejects(
      prepareChange({ text, afterText: on, trusted: true }),
      (err) => err.message === TEAMS_REFUSAL,
    );
  } finally {
    if (was === undefined) delete process.env.VERA_STATE;
    else process.env.VERA_STATE = was;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("teams that were ever on are remembered, and a refused turn-on is not", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "teams-on-"));
  const before = process.env.VERA_STATE;
  process.env.VERA_STATE = dir;
  t.after(() => {
    if (before === undefined) delete process.env.VERA_STATE;
    else process.env.VERA_STATE = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const tenant = { id: "x", features: { teams: true } };
  assert.equal(teamsRefusalOf(tenant), TEAMS_REFUSAL);
  assert.equal(teamsWereOn(dir), false);
  assert.equal(teamsRefusalOf(tenant, { ownVera: true }), null);
  assert.equal(teamsWereOn(dir), true);
  // Switching them off forgets nothing, and marking twice changes nothing.
  assert.equal(teamsRefusalOf({ id: "x", features: { teams: false } }), null);
  markTeamsOn(dir);
  assert.equal(teamsWereOn(dir), true);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { prepareChange } from "../../services/settings/changes.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { TEAMS_REFUSAL, knowsTeams, teamsRefusal } from "./teams.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A state directory whose last update replaced a release with this compose file, or no update at all. */
function state(composeText) {
  const dir = mkdtempSync(join(tmpdir(), "teams-"));
  if (composeText !== undefined) {
    const previous = join(dir, "update/previous");
    mkdirSync(join(previous, "product/deploy/compose"), { recursive: true });
    writeFileSync(join(previous, "release.json"), "{}");
    writeFileSync(join(previous, "product/deploy/compose/compose.yml"), composeText);
  }
  return dir;
}

test("teams wait for the release a rollback goes back to to know person accounts, team shares and their own Vera", () => {
  const older = state("name: vera\nservices: {}\n");
  const half = state("name: vera\nx-vera-knows: [person-accounts, team-shares]\n");
  const knowing = state("name: vera\nx-vera-knows: [person-accounts, team-shares, own-vera]\n");
  const fresh = state();
  try {
    assert.equal(teamsRefusal(older, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(half, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(knowing, { ownVera: true }), null);
    assert.equal(teamsRefusal(fresh, { ownVera: true }), null);
    assert.equal(teamsRefusal(knowing), null);
  } finally {
    for (const dir of [older, half, knowing, fresh]) rmSync(dir, { recursive: true, force: true });
  }
});

test("this release says it knows what teams write, and that it gives a person of a team their own Vera", () => {
  assert.equal(knowsTeams(repo), true);
  const compose = readFileSync(join(repo, "deploy/compose/compose.yml"), "utf8");
  assert.ok(parse(compose, { merge: true })["x-vera-knows"].includes("own-vera"));
});

test("the loader and Settings refuse a tenant file that turns teams on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teams-tenant-"));
  /* An installation whose rollback would land on a release that serves a person of a team nothing. */
  const behind = state("name: vera\nx-vera-knows: [person-accounts, team-shares]\n");
  const was = process.env.VERA_STATE;
  process.env.VERA_STATE = behind;
  try {
    const text = readFileSync(join(repo, "examples/tenants/example/tenant.yaml"), "utf8");
    const tenant = parse(text);
    const on = stringify({ ...tenant, features: { ...tenant.features, teams: true } });
    writeFileSync(join(dir, "tenant.yaml"), on);
    assert.throws(() => loadTenant(dir), (err) => err.message.endsWith(TEAMS_REFUSAL));
    await assert.rejects(prepareChange({ text, afterText: on, trusted: true }), (err) => err.message === TEAMS_REFUSAL);
  } finally {
    if (was === undefined) delete process.env.VERA_STATE;
    else process.env.VERA_STATE = was;
    rmSync(dir, { recursive: true, force: true });
    rmSync(behind, { recursive: true, force: true });
  }
});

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

test("teams wait for the release a rollback goes back to to know person accounts and team shares", () => {
  const older = state("name: vera\nservices: {}\n");
  const knowing = state("name: vera\nx-vera-knows: [person-accounts, team-shares]\n");
  const accountsOnly = state("name: vera\nx-vera-knows: [person-accounts]\n");
  const fresh = state();
  try {
    assert.equal(teamsRefusal(older, { ownVera: true }), TEAMS_REFUSAL);
    assert.equal(teamsRefusal(knowing, { ownVera: true }), null);
    assert.equal(teamsRefusal(accountsOnly, { ownVera: true }), TEAMS_REFUSAL, "it would drop what was shared with a team");
    assert.equal(teamsRefusal(fresh, { ownVera: true }), null);
    /* and, until people of a team have a Vera of their own, everywhere */
    assert.equal(teamsRefusal(knowing), TEAMS_REFUSAL);
  } finally {
    for (const dir of [older, knowing, accountsOnly, fresh]) rmSync(dir, { recursive: true, force: true });
  }
});

test("this release says it knows person accounts and team shares", () => {
  assert.equal(knowsTeams(repo), true);
});

test("the loader and Settings refuse a tenant file that turns teams on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teams-tenant-"));
  const was = process.env.VERA_STATE;
  process.env.VERA_STATE = dir;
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
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMemoryDatabase } from "./doctor-memory.mjs";

test("an outside memory database has a row that says what is wrong with it or what the connection proves, and the bundled one has none", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "doctor-memory-"));
  try {
    const password = ["s3", "cret"].join("");
    let answer = { code: 0, stdout: "180004|0.8.5|t|serving\n", stderr: "" };
    const asked = [];
    // The look is a detached container: started, waited for, its log read.
    const exec = (_command, args, { env } = {}) => {
      if (args[0] === "run") return (asked.push({ args, env }), { code: 0, stdout: "", stderr: "" });
      if (args[0] === "wait") return { code: 0, stdout: `${answer.code}\n`, stderr: "" };
      return args[0] === "logs" ? { ...answer, code: 0 } : { code: 0, stdout: "", stderr: "" };
    };
    const row = () => checkMemoryDatabase({ stateDir, exec });
    writeFileSync(join(stateDir, "hindsight.env"), "HINDSIGHT_API_LLM_MODEL=m1\n");
    assert.equal(row(), null);
    assert.deepEqual(asked, []);

    const rendered = (mode) => writeFileSync(join(stateDir, "hindsight.env"), `HINDSIGHT_API_DATABASE_URL=postgresql://app:${password}@db.example.test/memory${mode}\n`);
    rendered("?sslmode=verify-full");
    assert.deepEqual(row(), { name: "memory-database", status: "pass", reason: "db.example.test:5432/memory: PostgreSQL 18.4, pgvector 0.8.5, TLS, the server's certificate checked" });
    assert.ok(!asked[0].args.some((a) => a.includes(password)) && asked[0].env.PGPASSWORD === password);
    rendered("?sslmode=require");
    assert.match(row().reason, /certificate not checked \(sslmode=require/);
    rendered("");
    answer = { code: 0, stdout: "170002|0.8.0|f|\n", stderr: "" };
    assert.match(row().reason, /PostgreSQL 17\.2.*not encrypted \(sslmode=prefer\)/);
    for (const [stdout, why] of [["160004|0.8.5|t|serving", /PostgreSQL 16\.4: the memory runs on 17 or 18/], ["180004||t|serving", /no pgvector/], ["180004|0.7.4|t|serving", /older than 0\.8/],
      ["180004|0.8.5|t|retired", /a move left this database behind/], ["180004|0.8.5|t|loading", /did not finish loading/]]) {
      answer = { code: 0, stdout, stderr: "" };
      assert.deepEqual([row().status, why.test(row().reason)], ["fail", true], stdout);
    }
    answer = { code: 2, stdout: "", stderr: "psql: error: connection refused\n" };
    assert.match(row().reason, /does not answer: psql: error: connection refused/);
    assert.ok(!row().reason.includes(password));
    mkdirSync(join(stateDir, "update"));
    writeFileSync(join(stateDir, "update", "hindsight-database.json"), JSON.stringify({ state: "loading", by: "restore" }));
    assert.match(row().reason, /a restore did not finish/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

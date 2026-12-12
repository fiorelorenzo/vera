// The public hostname answering 200 is not enough: on 2026-11-02 the head's door answered it with an empty 200 behind a passing row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTunnel } from "./lib/doctor.mjs";

const answer = (status, body) => async () => new Response(body, { status, headers: { "content-type": "text/html" } });

test("the public hostname passes only when the head's page comes back", async () => {
  assert.equal((await checkTunnel("vera.example.test", 1000, answer(200, "<!DOCTYPE html><html><head></head></html>"))).status, "pass");
  const empty = await checkTunnel("vera.example.test", 1000, answer(200, ""));
  assert.equal(empty.status, "fail");
  assert.match(empty.reason, /empty body/);
  assert.equal((await checkTunnel("vera.example.test", 1000, answer(200, "OK"))).status, "fail", "a body that is not a page is not the head");
  assert.equal((await checkTunnel("vera.example.test", 1000, answer(502, "bad gateway"))).status, "fail");
});

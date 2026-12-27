// What every key wrapper has to do (`key-wrapper.mjs`), asked of the file at home and of the key service's double: a cloud maker is added to `MAKERS` and passes it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyService } from "./key-service.fixture.mjs";
import { createFileWrapper } from "./key-wrapper.mjs";

const MAKERS = {
  "the file at home": () => createFileWrapper({ env: { VERA_VAULT_KEY_FILE: join(mkdtempSync(join(tmpdir(), "wrapper-")), "vault.key") } }),
  "the key service": createKeyService,
};

for (const [name, make] of Object.entries(MAKERS)) {
  test(`${name}: a wrapped key comes back to its own tenant alone, and a changed one never`, async () => {
    const wrapper = make();
    const key = randomBytes(32);
    const sealed = await wrapper.wrap("acme", key);
    await wrapper.wrap("globex", randomBytes(32));
    assert.equal(sealed.wrappedBy, await wrapper.current("acme"));
    assert.ok(!sealed.wrapped.includes(key.toString("base64")));
    assert.deepEqual(await wrapper.unwrap("acme", sealed), key);
    await assert.rejects(async () => wrapper.unwrap("globex", sealed));
    await assert.rejects(async () => wrapper.unwrap("acme", { ...sealed, wrapped: `${sealed.wrapped.slice(0, -4)}AAAA` }));
  });

  test(`${name}: after a rotation new keys are wrapped by the new wrapping key and earlier ones still open, until it is retired`, async () => {
    const wrapper = make();
    const key = randomBytes(32);
    const before = await wrapper.wrap("acme", key);
    await wrapper.rotate(["acme"]);
    const after = await wrapper.wrap("acme", key);
    assert.notEqual(after.wrappedBy, before.wrappedBy);
    assert.deepEqual(await wrapper.unwrap("acme", before), key);
    assert.deepEqual(await wrapper.retire("acme", new Set([before.wrappedBy])), [], "one somebody still needs is kept");
    assert.deepEqual(await wrapper.retire("acme", new Set()), [before.wrappedBy], "and never the current one");
    await assert.rejects(async () => wrapper.unwrap("acme", before));
    assert.deepEqual(await wrapper.unwrap("acme", after), key);
  });

  test(`${name}: destroying a tenant says whether a copy of its wrapped key still opens, and tells the truth`, async () => {
    const wrapper = make();
    const key = randomBytes(32);
    const kept = await wrapper.wrap("acme", key);
    const other = await wrapper.wrap("globex", key);
    const { revoked } = await wrapper.destroy("acme");
    if (revoked) await assert.rejects(async () => wrapper.unwrap("acme", kept));
    else assert.deepEqual(await wrapper.unwrap("acme", kept), key);
    assert.deepEqual(await wrapper.unwrap("globex", other), key, "another tenant is untouched");
  });
}

// LOR-1148: the envelope every release before the key id wrote (`assistant-vault:v1:<base64url(iv | tag | ciphertext)>`), made here for the tests that prove an old
// value still opens. The product itself no longer writes it.
import { createCipheriv, randomBytes } from "node:crypto";

export function sealV1(value, { key, aad }) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(Buffer.from(String(value), "utf8")), cipher.final()]);
  return `assistant-vault:v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

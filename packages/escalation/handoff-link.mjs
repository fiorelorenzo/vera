// The token primitives (`secret-store.mjs`) and the redaction of a link in a log or a record (`handoff.mjs`).
//
// This file used to mint and claim the screen's own link (`/h/<handoffId>/<token>`, LOR-521). That link is gone
// (LOR-674): the screen is shown inside the head, through the signed-in session (`screen-route.mjs`), so no address of it is
// ever minted, pushed, logged or handed to a model. The decision page (`/d/`) and the password form (`/s/`) are gone too
// (LOR-673): a question is answered inside the app. What stays is the token hash a password request keeps its id by.
import { createHash, timingSafeEqual } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const same = (hex, plain) => {
  const a = Buffer.from(hex, "hex");
  const b = Buffer.from(sha(plain), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The link with its token replaced, for logs and records. */
export function redactLink(url) {
  return String(url).replace(/(\/[hsd]\/[0-9a-f-]{36}\/)[^/?#\s)]+/g, "$1<token>");
}

export { sha as tokenHash, same as tokenMatches };

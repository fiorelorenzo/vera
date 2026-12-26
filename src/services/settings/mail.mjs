// The Email page of Settings (docs/administer/mail.md): the rules of a change to `mail` and its password. The installation's owner alone changes them: whoever
// runs the server account mail goes through reads every password link, the owner's too. The password goes to the vault like every credential, under
// `MAIL_PASSWORD_REF`; sending, the test included, is the head's.
import { ownerEmail, normalizeEmail } from "../../tenant/capabilities.mjs";
import { MAIL_PASSWORD_REF } from "../../tenant/tenant.mjs";
import { ChangeError } from "./changes.mjs";

/** The file of the password: `MAIL_PASSWORD` -> `mail-password`. */
const FILE = "mail-password";

/** The entry in `credentials` a password typed for the first time needs, added to the change's own operations. */
export function completeMailOps(config, ops, creds) {
  if (!Array.isArray(ops)) return ops;
  const typed = creds.some((c) => c.action === "set" && c.ref === MAIL_PASSWORD_REF) && !Object.hasOwn(config.credentials ?? {}, MAIL_PASSWORD_REF);
  return typed ? [{ op: "set", path: ["credentials", MAIL_PASSWORD_REF], value: FILE }, ...ops] : ops;
}

/**
 * Refuses a change to the mail server or its password by anyone but the owner. A change that touches neither passes.
 * @param {{ caller: { email: string }, before: object, paths: (string|number)[][], creds: { ref: string }[] }} args
 */
export function checkMailChange({ caller, before, paths, creds }) {
  const touched = paths.some((path) => path[0] === "mail" || (path[0] === "credentials" && path[1] === MAIL_PASSWORD_REF)) || creds.some((c) => c.ref === MAIL_PASSWORD_REF);
  if (!touched || (ownerEmail(before) !== null && normalizeEmail(caller.email) === ownerEmail(before))) return;
  const message = "The mail server is changed by the installation's owner alone.";
  throw new ChangeError(message, { code: "not_owner", status: 403, problems: [{ path: "mail", message }] });
}

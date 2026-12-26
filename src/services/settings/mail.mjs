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

/** Who the file names as the owner: the address, and the head id that stands for the same person. */
const ownership = (tenant) => [ownerEmail(tenant), tenant.access?.ownerUserId ?? null];

/**
 * Refuses a change of who owns the installation by anyone but the owner: what is the owner's alone, the mail server among it, would otherwise be
 * anyone's who names themselves first. The operator's command line is not judged here.
 * @param {{ caller: { email: string }, before: object, after: object }} args
 */
export function checkOwnerChange({ caller, before, after }) {
  const [email, id] = ownership(before);
  const [nextEmail, nextId] = ownership(after);
  if ((email === nextEmail && id === nextId) || (email !== null && normalizeEmail(caller.email) === email)) return;
  const message = "Only the installation's owner can make someone else the owner.";
  throw new ChangeError(message, { code: "owner_change", status: 403, problems: [{ path: "access.owner", message }] });
}

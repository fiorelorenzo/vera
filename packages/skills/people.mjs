// Which person an email is, for the operator's commands (LOR-925): the person key of the head's user with that email, the one a library lives
// under (`people/<key>`). The installation's owner is known from the tenant file when it names the owner's user id; anyone else is the head's
// own record of the person, found by email.
import { normalizeEmail } from "@assistant/core/capabilities.mjs";
import { userKeyOf } from "@assistant/core/memory-bank.mjs";
import { ownerUserIdOf } from "@assistant/core/scope.mjs";

/**
 * @param {{ tenant: () => object, mongo: ReturnType<import("./mongo.mjs").createMongo> | null }} deps  `tenant` is read at each call, so a person added in Settings is found without a restart.
 * @returns {(email: string) => Promise<string | null>} the person key, or null when the installation has no such person
 */
export function createPeople({ tenant, mongo }) {
  return async function resolvePerson(email) {
    const wanted = normalizeEmail(email);
    if (!wanted) return null;
    const current = tenant();
    const known = ownerUserIdOf(current);
    if (known && normalizeEmail(current.access?.owner) === wanted) return userKeyOf(known);
    if (!mongo) return null;
    const user = await (await mongo.db()).collection("users").findOne({ email: wanted }, { projection: { _id: 1 } });
    return user ? userKeyOf(String(user._id)) : null;
  };
}

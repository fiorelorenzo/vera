// The plans a person started, in their export (`../../erasure`).
import { safeName } from "../../erasure/bundle.mjs";

/** @param {{ plans: { find: Function } }} deps the plans' store (`store.mjs`) */
export const planningExporters = ({ plans }) => ({
  async plans({ userId }, out) {
    for (const { wake: _wake, by: _by, ...plan } of await plans.find({ by: userId }, { all: true })) await out.json(`plans/${safeName(plan.title)} (${plan.id}).json`, plan);
  },
});

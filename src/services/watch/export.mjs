// The addresses a person watches, in their export (`../../erasure`).
import { ownsRecord } from "../../tenant/scope.mjs";

/** @param {{ store: { all: () => object[] }, tenant: () => object | null }} deps */
export const watchExporters = ({ store, tenant }) => ({
  async watches(person, out) {
    const theirs = store.all().filter((watch) => ownsRecord(tenant(), person, watch.userId));
    if (theirs.length > 0) await out.json("watches/watches.json", theirs.map(({ userId: _userId, ...watch }) => watch));
  },
});

// The addresses a person watches, in their export (`../../erasure`).
import { ownsRecord } from "../../tenant/scope.mjs";

/** @param {{ store: { all: () => object[] } }} deps */
export const watchExporters = ({ store }) => ({
  async watches(person, out) {
    const theirs = store.all().filter((watch) => ownsRecord(person, watch.userId));
    if (theirs.length > 0) await out.json("watches/watches.json", theirs.map(({ userId: _userId, ...watch }) => watch));
  },
});

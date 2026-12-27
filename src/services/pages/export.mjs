// A person's saved drafts and documents in their export (`../../erasure`): each page as it is, and its earlier revisions beside it.
import { safeName } from "../../erasure/bundle.mjs";
import { ownsRecord } from "../../tenant/scope.mjs";

/** @param {{ store: { all: () => object[] }, tenant: () => object | null }} deps */
export const pagesExporters = ({ store, tenant }) => ({
  async pages(person, out) {
    for (const page of store.all().filter((each) => ownsRecord(tenant(), person, each.userId))) {
      const name = `${safeName(page.title)} (${page.id})`;
      await out.file(`pages/${name}.md`, page.content);
      for (const earlier of page.history) await out.file(`pages/earlier/${name}/${earlier.revision}.md`, earlier.content);
    }
  },
});

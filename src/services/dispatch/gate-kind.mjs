// LOR-598: what a link in a gate's question looks like, so the dispatch record (`dispatch.mjs`) can keep
// a gate's question on a run's record without the link it may carry. Pure.
//
// A screen handoff carries a single-use link in its question (`/h/<id>/<token>`); a worker's own text may carry any address. The gate's `kind`
// (`gate`, `handoff` or `password`) is recorded by whoever creates it, never read back from the text.

/** A link, absolute or relative, to the handoff screen (or any address a worker wrote). */
export const GATE_LINK = /https?:\/\/\S+|\/[hsd]\/[0-9a-f-]{36}(?:\/[A-Za-z0-9_-]{20,})?/g;

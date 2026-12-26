// A temporary chat keeps nothing. The head knows which chat a tool call comes from (the stored conversation, never a browser's or a model's word for an existing one:
// `isTemporaryChat` in `@librechat/api`) and says so in the call's own `params._meta`, which no tool argument reaches; a service that keeps things refuses there
// what would keep something (the memory gate for every memory write, `createRpcHandler` for the services that declare what stays readable). Reading is not touched.

export const TEMPORARY_META = "vera/temporary";

/** What the model is told, in words it can pass on. */
export const TEMPORARY_REFUSAL = "This is a temporary chat, so nothing from it is kept: nothing was saved or changed. Tell the person if it matters (they can ask again in a normal chat). Do not retry and do not work around it.";

/** Whether the head marked this `tools/call`'s params as a temporary chat's. The mark is taken out, so nothing behind sees it. */
export function takeTemporary(params) {
  const meta = params?._meta;
  if (!meta || typeof meta !== "object" || !(TEMPORARY_META in meta)) return false;
  const marked = Boolean(meta[TEMPORARY_META]);
  delete meta[TEMPORARY_META];
  if (Object.keys(meta).length === 0) delete params._meta;
  return marked;
}

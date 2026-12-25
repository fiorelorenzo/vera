// The moments a tenant file may give a line to (`brand.face.statusWords`): the working row's words. The faces themselves are
// drawn by the head's rig (`apps/librechat/client/src/components/Face/`); nothing here draws.

/** The nine expressions, in the order the sheet lists them. What each one means is in `docs/decisions.md`. */
export const FACE_EXPRESSIONS = Object.freeze(["idle", "listening", "thinking", "working", "browsing", "waiting", "done", "sorry", "asleep"]);

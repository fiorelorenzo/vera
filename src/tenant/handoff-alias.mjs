// The handoff tools moved from the `dispatch` server to the `escalation` server (the escalation service answers `request_handoff`, `end_handoff` and
// `list_browser_profiles`, `src/services/escalation/handoff-mcp.mjs`). A tenant file written before that names them under the old server: a voice's `eager`
// carries `request_handoff_mcp_dispatch`, its `deny.dispatch` and `keep.dispatch` name the bare tools, and the `dispatch` server's own `approval` and
// `writeTools` may. When the tenant declares an `escalation` server, those names are read as the new server's, for one release (the alias; the rename of the
// keys in the file itself is the change that removes it):
//
//   - a voice that mounts `dispatch` mounts `escalation` too, so the tools it was offered are still offered, from the new address;
//   - `<tool>_mcp_dispatch` in `eager` is `<tool>_mcp_escalation`;
//   - a moved tool the voice denied (or left out of its `keep`) on `dispatch` is denied (left out) on `escalation`, and the dispatch copy is denied, so a voice is
//     never offered the same tool from two servers;
//   - a moved tool the `dispatch` server asks approval for is asked on `escalation` as well.
//
// A tenant that declares no `escalation` server is read as before: its voices reach the tools through the dispatch server, which still answers them.
// Pure: it rewrites the parsed tenant it is given and returns it.

/** The tools that moved (the three the escalation service serves to a voice). */
export const MOVED_HANDOFF_TOOLS = Object.freeze(["request_handoff", "end_handoff", "list_browser_profiles"]);

const unique = (list) => [...new Set(list)];
const keyOf = (tool, server) => `${tool}_mcp_${server}`;

/** @param {{ servers: Array<any>, voices: Array<any> }} tenant */
export function aliasMovedHandoffTools(tenant) {
  if (tenant.features?.escalation !== true) return tenant;
  const escalation = tenant.servers.find((server) => server.name === "escalation" && server.transport.kind === "streamable-http");
  if (!escalation) return tenant;
  const dispatch = tenant.servers.find((server) => server.name === "dispatch");
  if (dispatch) {
    for (const field of ["ask", "deny"]) {
      const moved = (dispatch.approval?.[field] ?? []).filter((pattern) => MOVED_HANDOFF_TOOLS.includes(pattern));
      if (moved.length) escalation.approval = { ...escalation.approval, [field]: unique([...(escalation.approval?.[field] ?? []), ...moved]) };
    }
    const writes = (dispatch.writeTools ?? []).filter((pattern) => MOVED_HANDOFF_TOOLS.includes(pattern));
    if (writes.length) escalation.writeTools = unique([...escalation.writeTools, ...writes]);
  }
  for (const voice of tenant.voices) {
    if (!voice.servers.includes("dispatch")) continue;
    if (!voice.servers.includes("escalation")) voice.servers = [...voice.servers, "escalation"];
    voice.eager = unique(voice.eager.map((key) => (MOVED_HANDOFF_TOOLS.some((tool) => key === keyOf(tool, "dispatch")) ? key.replace(/_mcp_dispatch$/, "_mcp_escalation") : key)));
    const keptOnDispatch = voice.keep.dispatch;
    if (keptOnDispatch) {
      const movedKeys = MOVED_HANDOFF_TOOLS.map((tool) => keyOf(tool, "dispatch")).filter((key) => keptOnDispatch.includes(key));
      voice.keep = { ...voice.keep, dispatch: keptOnDispatch.filter((key) => !movedKeys.includes(key)), escalation: unique([...(voice.keep.escalation ?? []), ...movedKeys.map((key) => key.replace(/_mcp_dispatch$/, "_mcp_escalation"))]) };
    }
    const deniedOnDispatch = voice.deny.dispatch ?? [];
    voice.deny = {
      ...voice.deny,
      dispatch: unique([...deniedOnDispatch, ...MOVED_HANDOFF_TOOLS]),
      ...(deniedOnDispatch.some((tool) => MOVED_HANDOFF_TOOLS.includes(tool)) ? { escalation: unique([...(voice.deny.escalation ?? []), ...deniedOnDispatch.filter((tool) => MOVED_HANDOFF_TOOLS.includes(tool))]) } : {}),
    };
  }
  return tenant;
}

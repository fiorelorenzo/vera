// Vera no longer hands coding work to agents: the `dispatch` server lists none of the assignment tools below (`dispatch_issue`, `dispatch_repo_task`,
// `dispatch_research`, `list_repos`, `list_runs`, `run_output`, `dispatch_answer_run`, `dispatch_send_to_run`); handoffs come from the escalation server. A tenant file
// written before that still names them (a voice's `eager`, `keep.dispatch`, `deny.dispatch`, the dispatch server's `approval`, `readTools`, `writeTools`), and it must
// keep loading, so the loader drops those names, says so in one line each (the retired-fields convention), and no voice is mounted an assignment tool.
// Removing this alias, with the dispatch tool-key alias, is a later card. Pure: it rewrites the parsed tenant it is given and returns what it dropped.

/** The tools of the dispatch server that no longer exist. */
export const RETIRED_ASSIGNMENT_TOOLS = Object.freeze(["dispatch_issue", "dispatch_repo_task", "dispatch_research", "list_repos", "list_runs", "run_output", "dispatch_answer_run", "dispatch_send_to_run"]);

// LibreChat strips the server's own name from the front of a tool's name before it builds the key (`dispatch_repo_task` is `repo_task_mcp_dispatch`).
const stripped = (tool) => tool.replace(/^dispatch_/, "");
const BARE = new Set(RETIRED_ASSIGNMENT_TOOLS);
const KEYS = new Set(RETIRED_ASSIGNMENT_TOOLS.flatMap((tool) => [`${tool}_mcp_dispatch`, `${stripped(tool)}_mcp_dispatch`]));

/**
 * @param {{ servers: Array<any>, voices: Array<any> }} tenant
 * @returns {string[]} the paths dropped, as the retired-fields rows name them.
 */
export function dropRetiredAssignmentTools(tenant) {
  const dropped = [];
  const filter = (list, path, set) => {
    for (const item of list) if (set.has(item)) dropped.push(`${path} (${item})`);
    return list.filter((item) => !set.has(item));
  };
  tenant.servers.forEach((server, i) => {
    if (server.name !== "dispatch") return;
    const at = `servers[${i}]`;
    for (const field of ["ask", "deny"]) {
      if (server.approval?.[field]) server.approval[field] = filter(server.approval[field], `${at}.approval.${field}`, BARE);
    }
    for (const field of ["readTools", "writeTools"]) if (server[field]) server[field] = filter(server[field], `${at}.${field}`, BARE);
  });
  tenant.voices.forEach((voice, i) => {
    const at = `voices[${i}]`;
    voice.eager = filter(voice.eager, `${at}.eager`, KEYS);
    if (voice.keep?.dispatch) voice.keep = { ...voice.keep, dispatch: filter(voice.keep.dispatch, `${at}.keep.dispatch`, new Set([...KEYS, ...BARE])) };
    if (voice.deny?.dispatch) voice.deny = { ...voice.deny, dispatch: filter(voice.deny.dispatch, `${at}.deny.dispatch`, BARE) };
  });
  return dropped;
}

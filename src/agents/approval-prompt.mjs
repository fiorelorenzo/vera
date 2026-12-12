// omp's own approval prompt, as it reaches the run's supervisor (LOR-1120).
//
// When omp's approval mode (or a `bash.patterns` rule, or a restricted folder) says a tool call needs its person's yes, omp opens a dialog through the extension UI. Over RPC that is
// a plain-text `select` (`extension_ui_request`, method `select`): the title is the whole prompt, the options are the choices (omp 19.4.1: `requestApproval`, `approvalChoiceLabels`
// in `packages/coding-agent/src/tools/approval.ts`; `ui.approve`, the structured dialog, does not exist in RPC mode). This module reads that text, nothing else, and fails closed:
// a select that is not that prompt, or that lacks the choices a yes and a no need, is `null`, and the supervisor cancels it, which omp reads as a refusal.
//
//   Allow tool: <name>                      the first line, always
//   Origin: MCP server tool                 for an MCP tool
//   Reason: <why omp asks>                  `Prompt required by bash pattern: <rule>`, `Restricted folder: <folder>`, `Critical pattern detected`, `target not yet approved` (ask and remember),
//                                           a tool's own reason; none when the mode asks
//   <the tool's own details>                `Command: ...`, `Arguments: ...`, the folder a grant would cover
//
// Choices: `Approve` (or `Approve Once` beside grants), `Approve <tool> for this session`, `Approve Directory: <folder>`, `Approve File` or `Approve` (the exact target), the same with an
// `Always ` in front (which lasts across sessions: not offered, since a run's omp directory goes with its container), and `Deny`.

/** The first line of the prompt: what tells it from any other select an extension opens. */
const HEADER = /^Allow tool: (\S.*)$/;

/**
 * @typedef {Object} ApprovalPrompt
 * @property {string} tool - omp's name for the tool.
 * @property {"mode" | "pattern" | "restricted" | "critical" | "target" | "other"} source - what made omp ask.
 * @property {string} rule - the pattern or the folder that made it ask, for `pattern` and `restricted`; else the tool's own reason.
 * @property {string} detail - what the call is, as omp wrote it (the command, the arguments), without the header.
 * @property {{ once: string, deny: string, session?: string, folder?: string, target?: string }} choices - omp's own label of each answer the person may give.
 */

/**
 * @param {{ title?: unknown, options?: unknown }} request - an `extension_ui_request` of method `select`.
 * @returns {ApprovalPrompt | null}
 */
export function parseApprovalPrompt(request) {
  const lines = String(request?.title ?? "").split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  const options = Array.isArray(request?.options) ? request.options.filter((option) => typeof option === "string") : [];
  if (!header) return null;

  let at = 1;
  let reason = "";
  for (; at < lines.length; at++) {
    const row = /^(Origin|Reason): ?(.*)$/.exec(lines[at]);
    if (!row) break;
    if (row[1] === "Reason") reason = row[2].trim();
  }
  const detail = lines.slice(at).join("\n").trim();

  // The answers. `Approve` is the one-call answer unless a grant sits beside it, when omp calls that one `Approve Once` and `Approve` is the exact target's grant.
  const deny = options.find((option) => option === "Deny");
  const once = options.includes("Approve Once") ? "Approve Once" : options.includes("Approve") ? "Approve" : undefined;
  if (deny === undefined || once === undefined) return null;
  const session = options.find((option) => /^Approve .+ for this session$/.test(option));
  const folder = options.find((option) => /^Approve Directory: /.test(option));
  const target = once === "Approve Once" ? options.find((option) => option === "Approve File" || option === "Approve") : undefined;

  let source = "mode";
  let rule = reason;
  const pattern = /^Prompt required by bash pattern: (.*)$/.exec(reason);
  const restricted = /^Restricted folder: (.*)$/.exec(reason);
  if (reason === "") source = "mode";
  else if (pattern) [source, rule] = ["pattern", pattern[1]];
  else if (restricted) [source, rule] = ["restricted", restricted[1]];
  else if (/^Critical pattern detected/.test(reason)) source = "critical";
  else if (reason === "target not yet approved") source = "target";
  else source = "other";

  return { tool: header[1].trim(), source, rule, detail, choices: { once, deny, ...(session ? { session } : {}), ...(folder ? { folder } : {}), ...(target ? { target } : {}) } };
}

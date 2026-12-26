import { EDITED_SENT_MARK, EDITED_TRIED_MARK } from 'librechat-data-provider';
import { isDeepStrictEqual } from 'util';
import type { Agents } from 'librechat-data-provider';
import { argumentsObject } from './args';

/** A call the person changed on its card: what it runs with, and the fields that differ from what the voice wrote. */
export interface EditedCall {
  args: Record<string, unknown>;
  /** A field the person removed is `null`. */
  changed: Record<string, unknown>;
}

export function editedCalls(
  requests: readonly Agents.ToolApprovalRequest[] | undefined,
  decisions: readonly Agents.ToolApprovalResolution[] | undefined,
): Map<string, EditedCall> {
  const edited = new Map<string, EditedCall>();
  for (const decision of decisions ?? []) {
    const request = requests?.find((entry) => entry.tool_call_id === decision.tool_call_id);
    if (decision.decision !== 'edit' || request == null) {
      continue;
    }
    const args = argumentsObject(decision.editedArguments);
    const before = argumentsObject(request.arguments);
    const changed = Object.fromEntries(
      [...new Set([...Object.keys(before), ...Object.keys(args)])]
        .filter((key) => key !== 'intent' && !isDeepStrictEqual(before[key], args[key]))
        .map((key) => [key, args[key] ?? null]),
    );
    if (Object.keys(changed).length > 0) {
      edited.set(request.tool_call_id, { args, changed });
    }
  }
  return edited;
}

/** The line an edited call's result opens with, or goes with its failure: the voice wrote one text and another one was run. */
export function editedNote({ changed }: EditedCall, failed = false): string {
  const fields = JSON.stringify(changed);
  return failed
    ? `The person edited this call on its card before it ran, and it failed. ${EDITED_TRIED_MARK}${fields}. Use these, not what you wrote, if you try again.`
    : `The person edited this call on its card before it ran. ${EDITED_SENT_MARK}${fields}. That is what exists, not what you wrote: use it when you report or remember it.`;
}

/** The thread's record of each edited call holds what ran, in the form it held the voice's arguments. A subagent's calls are inside its own. */
export function recordEditedArguments(
  content: ReadonlyArray<Agents.MessageContentComplex | undefined> | undefined,
  edited: ReadonlyMap<string, EditedCall>,
): void {
  for (const part of content ?? []) {
    const call = (part as { tool_call?: Agents.ToolCall & { subagent_content?: [] } } | undefined)
      ?.tool_call;
    if (call == null) {
      continue;
    }
    const args = call.id != null ? edited.get(call.id)?.args : undefined;
    if (args != null) {
      call.args = typeof call.args === 'string' ? JSON.stringify(args) : args;
    }
    recordEditedArguments(call.subagent_content, edited);
  }
}

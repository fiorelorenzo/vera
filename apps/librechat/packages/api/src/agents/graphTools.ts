/**
 * TENANT-ONLY. The tools a run adds beside the agent's own definitions, as `graphTools`. No agent config names them, and the SDK
 * drops a stored call whose name is not in the run's tool set when it formats the history, so `buildRunToolSet` keeps the names
 * this file exports. A tool `run.ts` adds that way is built here.
 */
import type { GenericTool } from '@librechat/agents';
import type { ToolInputValidationError } from './toolValidation';
import { ASK_USER_QUESTION_TOOL_NAME, createAskUserQuestionTool } from './hitl/askUserQuestionTool';
import { PRESENT_TOOL_NAME, createPresentTool } from './hitl/present';
import { LIST_RUN_FILES_TOOL, PUBLISH_ARTIFACT_TOOL } from './files/runtime';

type AskToolFactory = (
  heldToolNames: ReadonlySet<string>,
  validationErrors?: Map<string, ToolInputValidationError>,
  isMessage?: (toolName: string) => boolean,
) => GenericTool;

const ASK_TOOLS: Readonly<Record<string, AskToolFactory>> = {
  [ASK_USER_QUESTION_TOOL_NAME]: (_held, errors) =>
    createAskUserQuestionTool(errors) as unknown as GenericTool,
  [PRESENT_TOOL_NAME]: (held, errors, isMessage) =>
    createPresentTool(held, errors, isMessage) as unknown as GenericTool,
};

/** The tools that stop the run for the person, for a run that can wait for them. */
export function createAskGraphTools(
  heldToolNames: ReadonlySet<string>,
  validationErrors?: Map<string, ToolInputValidationError>,
  isMessage?: (toolName: string) => boolean,
): GenericTool[] {
  return Object.values(ASK_TOOLS).map((create) =>
    create(heldToolNames, validationErrors, isMessage),
  );
}

/** Every name a run may have added: a past call of one stays in the history whatever this run adds. */
export const GRAPH_TOOL_NAMES: readonly string[] = [
  ...Object.keys(ASK_TOOLS),
  /** `createRunFileTools`, added where the run shares files. */
  LIST_RUN_FILES_TOOL,
  PUBLISH_ARTIFACT_TOOL,
];

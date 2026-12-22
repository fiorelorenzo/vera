import { z } from 'zod';
import { tool } from '@librechat/agents/langchain/tools';
import { askUserQuestions } from '@librechat/agents';
import {
  PRESENT_ACTIONS,
  PRESENT_FORM_ID,
  PRESENT_LIMITS,
  PRESENT_QUESTION_ID,
  PRESENT_TOOL_NAME,
  absolutePointer,
  applyValues,
  isBinding,
  presentSurface,
  readAction,
  readSurface,
  resolveOpenTarget,
  splitKey,
  surfaceInputs,
  visibleText,
  walkSurface,
} from 'librechat-data-provider';
import type { PresentedSurface, SurfaceState } from 'librechat-data-provider';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { ToolInputValidationError } from '../toolValidation';
import { recordToolInputValidationError } from '../toolValidation';

export { PRESENT_TOOL_NAME };

const L = PRESENT_LIMITS;

/**
 * The description is the whole catalog the model is told about, and it sits in the tool list of every turn: every word is paid for in
 * the prompt, so it names each component once with its properties.
 */
const PRESENT_DESCRIPTION = [
  'Show the person a surface (choices, pictures, drafts, tables) and optionally wait for an answer.',
  '`components`: flat A2UI list of {id, component, ...props}, one with id "root". Text{text}; Image{url,description};',
  'Row|Column|List{children:[id]|{componentId,path}}; Card{child}; Tabs{tabs:[{title,child}]}; Divider;',
  'Button{child,variant:primary|default,action:{event:{name,context}}}; CheckBox{label,value}; TextField{label,value};',
  'ChoicePicker{label,options:[{label,value}],value:[]}; DateTimeInput{value,enableDate,enableTime};',
  'vera.ObjectPreview{title,subtitle,image,facts,value}; vera.Gallery{children,value} (value makes it a choice);',
  'vera.MessageDraft{channel,to,subject,body,editable}; vera.Table{columns:[{key,label}],rows}; vera.Facts{facts:[{label,value}]}.',
  'Values may be {"@path":"/x"} into `data`. To show what a tool returned, do not retype it: `refs` {"/x":{call:<tool call id>,path:"/items"}}.',
  'Event names: answer, dismiss, open{url} (app path or https), call_tool{tool,arguments} (asks you to make that call; approves nothing).',
].join(' ');

export const presentToolSchema: z.ZodObject<
  {
    title: z.ZodOptional<z.ZodString>;
    components: z.ZodArray<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    data: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    refs: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    questions: z.ZodOptional<
      z.ZodArray<
        z.ZodObject<
          { label: z.ZodString; options: z.ZodOptional<z.ZodArray<z.ZodString>> },
          z.core.$strict
        >
      >
    >;
    wait: z.ZodOptional<z.ZodBoolean>;
  },
  z.core.$strict
> = z
  .object({
    title: z.string().max(L.title).optional(),
    components: z.array(z.record(z.string(), z.unknown())).min(1),
    data: z.record(z.string(), z.unknown()).optional(),
    refs: z.record(z.string(), z.unknown()).optional(),
    questions: z
      .array(
        z.object({ label: z.string().min(1), options: z.array(z.string()).optional() }).strict(),
      )
      .max(L.questions)
      .optional()
      .describe('Extra questions under the surface.'),
    wait: z.boolean().optional().describe('Stop until answered (default when it asks).'),
  })
  .strict();

export type PresentToolInput = z.infer<typeof presentToolSchema>;

/** A surface the model wrote that cannot be shown; the message goes back to the model as the tool's error. */
export class PresentError extends Error {}

/** A surface the voice may show, with what it was read into. */
export interface CheckedSurface extends PresentedSurface {
  surface: SurfaceState;
}

function bindsUnder(value: unknown, targets: readonly string[]): boolean {
  if (isBinding(value)) {
    const pointer = absolutePointer(value['@path'], '');
    return targets.some((target) => pointer === target || pointer.startsWith(`${target}/`));
  }
  if (value == null || typeof value !== 'object') {
    return false;
  }
  return Object.values(value).some((item) => bindsUnder(item, targets));
}

/**
 * Check a surface against the catalog and against what the voice may do. Nothing on a button acts by itself, so this is where a
 * button the voice could not honour is refused.
 *
 * @param heldToolNames the tools the voice mounts at this run (its eager and deferred tools).
 */
export function checkPresented(
  input: PresentToolInput,
  heldToolNames: ReadonlySet<string>,
): CheckedSurface {
  const presented = presentSurface(input);
  const read = readSurface(presented?.document);
  if (presented == null || !read.ok) {
    const error = read.ok ? undefined : read.error;
    throw new PresentError(
      `The surface was not shown: ${error?.message} (at ${error?.path || '/'}).`,
    );
  }
  const targets = read.surface.refs.map((ref) => ref.target);
  for (const component of read.surface.components.values()) {
    const event = (component.action as { event?: Record<string, unknown> } | undefined)?.event;
    if (event == null) {
      continue;
    }
    const refuse = (why: string) => {
      throw new PresentError(`The surface was not shown: "${component.id}" ${why}.`);
    };
    if (!(PRESENT_ACTIONS as readonly unknown[]).includes(event.name)) {
      refuse(`has an action a surface cannot have; use ${PRESENT_ACTIONS.join(', ')}`);
    }
    const context = (event.context ?? {}) as Record<string, unknown>;
    if (
      event.name === 'open' &&
      typeof context.url === 'string' &&
      resolveOpenTarget(context.url) == null
    ) {
      refuse("opens neither one of the app's paths nor an https link with no credentials");
    }
    if (event.name !== 'call_tool') {
      continue;
    }
    if (!heldToolNames.has(String(context.tool))) {
      refuse(`calls "${String(context.tool)}", which is not a tool you hold`);
    }
    if (JSON.stringify(context.arguments ?? {}).length > L.argsJson) {
      refuse(`has arguments longer than ${L.argsJson} characters`);
    }
    if (bindsUnder(context.arguments, targets)) {
      refuse('binds its arguments to a reference; write them, or bind them to `data` or an input');
    }
  }
  return { ...presented, surface: read.surface };
}

/** The buttons of the drawn tree that answer, by component id, with what each shows. */
function buttonsOf(surface: SurfaceState): Array<{ label: string; value: string }> {
  const buttons = new Map<string, string>();
  walkSurface(surface, surface.data, (component, scope) => {
    const action =
      component.action === undefined ? null : readAction(component, surface.data, scope);
    if (action != null && action.name !== 'open') {
      const label = visibleText(surface, String(component.child), surface.data, scope);
      buttons.set(component.id, label || component.id);
    }
  });
  return [...buttons].map(([value, label]) => ({ value, label }));
}

export interface PresentQuestion {
  id: string;
  question: string;
  header?: string;
  kind?: typeof PRESENT_TOOL_NAME;
  surface?: PresentedSurface['document'];
  options?: Array<{ label: string; value: string }>;
}

/**
 * The surface as the `ask_user_question` batch the run pauses on: question `card` is the press (its options are the buttons), and
 * `form` carries what the person filled in. The head draws the document beside them; the tool reads the answer against the surface
 * it rebuilds from the call's own arguments, so a click cannot change what a button does.
 */
export function presentAsQuestions(checked: CheckedSurface): { questions: PresentQuestion[] } {
  const title = checked.document.title ?? '';
  const hasInputs = surfaceInputs(checked.surface, checked.surface.data).length > 0;
  return {
    questions: [
      {
        id: PRESENT_QUESTION_ID,
        ...(title !== '' && { header: title }),
        question: checked.document.fallback || title || PRESENT_TOOL_NAME,
        kind: PRESENT_TOOL_NAME,
        surface: checked.document,
        options: buttonsOf(checked.surface),
      },
      /** Values of inputs drawn from a reference are only known to the head, so a surface with references always carries them. */
      ...(hasInputs || checked.surface.refs.length > 0
        ? [{ id: PRESENT_FORM_ID, question: PRESENT_FORM_ID }]
        : []),
    ],
  };
}

function formOf(answer: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(answer ?? '{}');
    return parsed != null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What the model reads once the person pressed a button: built from its own surface, with from the click only which and what was typed. */
export function presentOutcome(
  checked: CheckedSurface,
  answers: Readonly<Record<string, string>>,
): string {
  const title = checked.document.title ?? '';
  const pressedKey = answers[PRESENT_QUESTION_ID] ?? '';
  const { id, scope } = splitKey(pressedKey);
  const component = checked.surface.components.get(id);
  const applied = applyValues(
    checked.surface,
    checked.surface.data,
    formOf(answers[PRESENT_FORM_ID]),
  );
  const action = component == null ? null : readAction(component, applied.data, scope);
  if (component == null || action == null || action.name === 'open') {
    return JSON.stringify({
      surface: title,
      pressed: null,
      next: 'No button of the surface was pressed. Carry on without it.',
    });
  }
  const label = visibleText(checked.surface, String(component.child), applied.data, scope);
  const asked = Object.fromEntries(
    checked.questions.flatMap(({ id: question, label: words }) =>
      applied.values[question] === undefined ? [] : [[words, applied.values[question]]],
    ),
  );
  const pressed = {
    id: pressedKey,
    label,
    action: action.name,
    ...(action.name !== 'call_tool' &&
      Object.keys(action.context).length > 0 && { context: action.context }),
  };
  const outcome = {
    surface: title,
    pressed,
    ...(Object.keys(applied.values).length > 0 && { values: applied.values }),
    ...(Object.keys(asked).length > 0 && { answers: asked }),
  };
  if (action.name === 'call_tool') {
    const { tool: name, arguments: args = {} } = action.context;
    return JSON.stringify({
      ...outcome,
      call: { tool: name, arguments: args },
      next:
        `The person pressed a button that asks you to call "${String(name)}" with exactly these arguments. Make that call now ` +
        'like any other call: if the tool asks for approval the person is asked again, and this press is not that approval.',
    });
  }
  return JSON.stringify({
    ...outcome,
    next:
      action.name === 'dismiss'
        ? 'The person closed the surface. Do nothing further for it.'
        : 'This is the person’s answer. Treat it as their reply.',
  });
}

/**
 * The `present` tool. With `wait` it pauses the run on the same interrupt and resume path as `ask_user_question` (the tool body
 * re-runs from the top on the resume pass, so the surface is rebuilt from the call's own checkpointed arguments). It never calls a
 * tool itself: a `call_tool` press comes back as a message that asks the model for an ordinary call, which meets the voice's mounts
 * and gates like any other. A surface that cannot be shown goes back to the model as an error once; the next one is shown as text.
 *
 * @param heldToolNames the names of the tools the voice holds, read when the surface is shown.
 */
export function createPresentTool(
  heldToolNames: ReadonlySet<string>,
  validationErrorsByToolCallId?: Map<string, ToolInputValidationError>,
): DynamicStructuredTool<typeof presentToolSchema> {
  let refused = false;
  const presentTool = tool(
    async (input: PresentToolInput, config?: { toolCall?: { id?: string } }) => {
      let checked: CheckedSurface;
      try {
        checked = checkPresented(input, heldToolNames);
      } catch (error) {
        if (!(error instanceof PresentError) || !refused) {
          refused = true;
          throw error;
        }
        return JSON.stringify({
          surface: input.title,
          shown: 'text',
          next: 'It could not be drawn, so only its text was shown. Do not retry: go on in plain words.',
        });
      }
      if (!checked.wait) {
        return JSON.stringify({
          surface: input.title,
          shown: true,
          next: 'The surface is in the chat. Carry on.',
        });
      }
      const resolution = askUserQuestions(presentAsQuestions(checked), {
        toolCallId: config?.toolCall?.id,
      });
      return presentOutcome(checked, resolution.answers);
    },
    { name: PRESENT_TOOL_NAME, description: PRESENT_DESCRIPTION, schema: presentToolSchema },
  );

  const invoke = presentTool.invoke.bind(presentTool);
  presentTool.invoke = (async (input, config) => {
    try {
      return await invoke(input, config);
    } catch (error) {
      const toolCallId =
        typeof input === 'object' && input != null && 'id' in input ? input.id : undefined;
      recordToolInputValidationError(validationErrorsByToolCallId, error, toolCallId);
      throw error;
    }
  }) as typeof presentTool.invoke;
  return presentTool;
}

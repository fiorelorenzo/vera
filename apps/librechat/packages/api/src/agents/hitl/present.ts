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
  childIds,
  isBinding,
  pointerSegments,
  presentSurface,
  readAction,
  readSurface,
  resolveOpenTarget,
  resolveValue,
  splitKey,
  surfaceInputs,
  visibleText,
  walkSurface,
  inputOf,
  isDraft,
  Constants,
  normalizeServerName,
} from 'librechat-data-provider';
import type { PresentedSurface, SurfaceState } from 'librechat-data-provider';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { ToolInputValidationError } from '../toolValidation';
import { recordToolInputValidationError } from '../toolValidation';
import { CANNOT_STOP, isBackgroundTask } from './askUserQuestionTool';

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
  'vera.MessageDraft{channel,to,subject,body}; vera.Table{columns:[{key,label}],rows}; vera.Facts{facts:[{label,value}]}.',
  'Nothing is sent from a surface: to send a message call the sending tool, whose approval card shows the draft. A',
  'vera.MessageDraft is only for a text nothing is about to send, with no button that answers or calls.',
  'Values may be {"@path":"/x"} into `data`. To show what a tool returned, do not retype it: `refs` {"/x":{call:<tool call id>,path:"/items"}}; or {artifact:<slug>} (title, url), {workspace:"folder/file"} (name, url), {file:<id>} (name only), {drive:<Drive file id>,account:<its Google server>} (a preview titled {"@path":"/x/name"}, with no `value`, shows owner, date, size, first rows or headings, and Open in Drive).',
  'A Button that answers or calls cannot read a top-level key that `refs` fills.',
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
    intent: z.ZodOptional<z.ZodString>;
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
    /** Every other tool takes this label, so the model writes it here too: read by nobody, and no reason to refuse the surface. */
    intent: z.string().optional(),
  })
  .strict();

export type PresentToolInput = z.infer<typeof presentToolSchema>;

/** A surface the model wrote that cannot be shown; the message goes back to the model as the tool's error. */
export class PresentError extends Error {}

/** A surface the voice may show, with what it was read into. */
export interface CheckedSurface extends PresentedSurface {
  surface: SurfaceState;
}

/** Every binding path anywhere inside a value. */
function bindingPaths(value: unknown): string[] {
  if (isBinding(value)) {
    return [value['@path']];
  }
  return value == null || typeof value !== 'object'
    ? []
    : Object.values(value).flatMap(bindingPaths);
}

/**
 * The head draws a surface with its references filled in and the tool reads it without them, so whatever a press tells the model, or
 * shows the person on the button, must not come from one: they would confirm something the model never reads. The rule is coarse on
 * purpose, with no index or nesting to get around: a reference owns the whole top-level key of the data model it sits under, and a
 * button that sends may read neither an owned key nor the root. A relative path reads under the list it is in, so it is refused when
 * any list around it is over an owned key or the root. A surface that does not wait sends its press as the person's own message, so
 * with references it has no inputs either.
 */
function refuseReadsOfReferences(presented: PresentedSurface, surface: SurfaceState): void {
  const keys = (refs: SurfaceState['refs']) =>
    new Set(refs.map((ref) => pointerSegments(ref.target)?.[0]));
  const owned = keys(surface.refs);
  /** What a Drive reference holds is read through the person's own account: no input may carry any of it back. */
  const drive = keys(surface.refs.filter((ref) => ref.kind === 'drive'));
  if (owned.size === 0) {
    return;
  }
  let sends = false;
  const walk = (
    id: string,
    inList: boolean,
    listReads: boolean,
    listReadsDrive: boolean,
    button?: string,
  ) => {
    const component = surface.components.get(id);
    if (component == null) {
      return;
    }
    const under = (path: string, over: typeof owned, list: boolean): boolean => {
      if (inList && !path.startsWith('/')) {
        return list;
      }
      const segments = pointerSegments(absolutePointer(path, ''));
      return over.size > 0 && segments != null && (segments.length === 0 || over.has(segments[0]));
    };
    const reads = (path: string): boolean => under(path, owned, listReads);
    const readsDrive = (path: string): boolean => under(path, drive, listReadsDrive);
    /** A preview's `value` is what a choice made of it sends back. */
    let sent: unknown = inputOf(component) == null ? undefined : component;
    if (component.component === 'vera.ObjectPreview') {
      sent = component.value;
    }
    if (bindingPaths(sent).some(readsDrive)) {
      throw new PresentError(
        `The surface was not shown: what "${component.id}" sends back reads a Drive reference. ` +
          'Name the file in the "title" of a preview and leave "value" out, or give it its own data.',
      );
    }
    const event = (component.action as { event?: Record<string, unknown> } | undefined)?.event;
    const sending = event != null && event.name !== 'open';
    sends ||= sending && event.name !== 'dismiss';
    const within = button ?? (sending ? component.id : undefined);
    const refuse = () => {
      throw new PresentError(
        `The surface was not shown: "${within}" reads a top-level key of the data model that a reference fills. ` +
          "Put referenced data and the button's own values under different top-level keys, or write them in the button.",
      );
    };
    if (within != null && bindingPaths(component).some(reads)) {
      refuse();
    }
    const children = component.children as { componentId?: string; path?: string } | undefined;
    if (children != null && !Array.isArray(children)) {
      const list = reads(String(children.path));
      if (within != null && list) {
        refuse();
      }
      walk(
        String(children.componentId),
        true,
        listReads || list,
        listReadsDrive || readsDrive(String(children.path)),
        within,
      );
      return;
    }
    for (const child of childIds(component)) {
      walk(child, inList, listReads, listReadsDrive, within);
    }
  };
  walk('root', false, false, false);
  if (!presented.wait && sends && surfaceInputs(surface, surface.data).length > 0) {
    throw new PresentError(
      'The surface was not shown: it has references and inputs and does not wait. Make it wait.',
    );
  }
}

/** The tools that send a message, by the name the head mounts them under (with or without the server's suffix). */
const SEND_TOOL =
  /^(?:send_gmail_message|MessageSend(?:Text|Image|Document)|MessageReply|messageforward|MessageForward|(?:slack_)?(?:send|schedule)_message|reply_to_message|forward_message|conversations_add_message)(?:_mcp_|$)/i;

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
  const hasDraft = [...read.surface.components.values()].some(isDraft);
  if (hasDraft && presented.questions.length > 0) {
    throw new PresentError(
      'The surface was not shown: a surface with a message draft asks nothing. Leave "questions" out; ask with ask_user_question.',
    );
  }
  for (const component of read.surface.components.values()) {
    /** Nothing answers a draft surface, so what was typed beside the draft would never be read. */
    if (hasDraft && inputOf(component) != null) {
      throw new PresentError(
        `The surface was not shown: "${component.id}" takes input beside a message draft, which nothing can submit. Leave it out; ask with ask_user_question.`,
      );
    }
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
    /** A preview draws its button with the word Open, so that is all it may do. */
    if (component.component === 'vera.ObjectPreview' && event.name !== 'open') {
      refuse('is a preview, whose button says Open; put a Button beside it for anything else');
    }
    /** By what the button does, never by its words: a surface cannot send, so one that looks as if it could is not drawn. */
    const sends =
      event.name === 'call_tool' &&
      SEND_TOOL.test(String((event.context as { tool?: unknown } | undefined)?.tool));
    if (sends || (hasDraft && (event.name === 'answer' || event.name === 'call_tool'))) {
      refuse(
        'cannot be on a surface: nothing is sent from one. To send a message, call the sending tool: its approval card shows ' +
          'the draft and is the one yes. A draft surface is only for a text nothing is about to send, with no button that answers or calls',
      );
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
  }
  const held = [...heldToolNames];
  for (const ref of read.surface.refs) {
    if (
      ref.kind === 'drive' &&
      !held.some((name) => {
        const suffix = `${Constants.mcp_delimiter}${normalizeServerName(ref.account ?? '')}`;
        /** The server's mail tools alone do not open its Drive to the voice. */
        return name.endsWith(suffix) && name.slice(0, -suffix.length).includes('drive');
      })
    ) {
      throw new PresentError(
        `The surface was not shown: a Drive reference names "${ref.account}", whose Drive tools you do not hold.`,
      );
    }
  }
  refuseReadsOfReferences(presented, read.surface);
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

/**
 * TENANT-ONLY: the message drafts of a surface as the person left them. A writing model may have written their text after the voice
 * drew them (docs/develop/head/approvals.md, "Text in your name"), so the answer carries the words that exist and that a send has to use.
 */
function draftsOf(surface: SurfaceState, data: unknown): Array<Record<string, unknown>> {
  return [...surface.components.values()]
    .filter((component) => component.component === 'vera.MessageDraft')
    .map((component) => ({
      to: resolveValue(component.to, data),
      subject: resolveValue(component.subject, data),
      body: resolveValue(component.body, data),
    }));
}

const SEND_DRAFTS =
  ' Nothing was sent. If the person asks to send a draft, call the sending tool with exactly the words in "drafts".';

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
    async (
      input: PresentToolInput,
      config?: { toolCall?: { id?: string }; configurable?: Record<string, unknown> },
    ) => {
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
        const context = config?.configurable?.executionContext as { depth?: number } | undefined;
        const drafts = draftsOf(checked.surface, checked.surface.data);
        return JSON.stringify({
          surface: input.title,
          shown: true,
          ...(drafts.length > 0 && { drafts }),
          next: context?.depth
            ? 'The surface is in your own panel, not in the person’s thread. If they must see it, say what it holds in your result.'
            : `The surface is in the chat. Carry on.${drafts.length > 0 ? SEND_DRAFTS : ''}`,
        });
      }
      if (isBackgroundTask(config)) {
        return JSON.stringify({ surface: input.title, shown: 'text', next: CANNOT_STOP });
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

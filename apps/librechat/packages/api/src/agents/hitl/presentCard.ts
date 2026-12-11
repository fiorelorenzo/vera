import { z } from 'zod';
import { tool } from '@librechat/agents/langchain/tools';
import { askUserQuestions } from '@librechat/agents';
import {
  PRESENT_CARD_EFFECTS,
  PRESENT_CARD_EMPTY_FIELD,
  PRESENT_CARD_LIMITS,
  PRESENT_CARD_QUESTION_ID,
  PRESENT_CARD_TOOL_NAME,
  resolveOpenTarget,
} from 'librechat-data-provider';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { PresentedCard, PresentedCardButton } from 'librechat-data-provider';
import type { ToolInputValidationError } from '../toolValidation';
import { recordToolInputValidationError } from '../toolValidation';

export { PRESENT_CARD_TOOL_NAME };

const L = PRESENT_CARD_LIMITS;

const PRESENT_CARD_DESCRIPTION = [
  'Put a card in the chat: a title, a short markdown note and up to four buttons the person can press.',
  'A button has one effect. "reply": the person answers with the button\'s label. "call_tool": the person asks you to call',
  'one of YOUR tools with the arguments you wrote on the button; the call you then make meets its approval like any other,',
  'and pressing the button approves nothing. "open": opens one of the app\'s own paths (/c/<id>, /approvals, /artifacts,',
  '/artifacts/<slug>, /schedules, /skills, /memory, /connections, /search) or an https link, and decides nothing.',
  '"dismiss": closes the card.',
  'Set wait to true (the default) to stop until the person presses a button; the result tells you which one.',
  'Set wait to false to show the card and carry on. A card can never approve or decline anything that is waiting for the',
  'person, and it never replaces asking in the chat when you need an answer you will act on: use it to offer choices and actions.',
  `Title at most ${L.title} characters, note at most ${L.body}, labels at most ${L.label}.`,
].join(' ');

const buttonSchema: z.ZodObject<
  {
    effect: z.ZodEnum<{ reply: 'reply'; call_tool: 'call_tool'; open: 'open'; dismiss: 'dismiss' }>;
    label: z.ZodString;
    tool: z.ZodOptional<z.ZodString>;
    arguments: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    open: z.ZodOptional<z.ZodString>;
  },
  z.core.$strict
> = z
  .object({
    effect: z.enum(PRESENT_CARD_EFFECTS).describe('What pressing the button does.'),
    label: z
      .string()
      .min(1)
      .max(L.label)
      .describe(`What the button says, naming the action. At most ${L.label} characters.`),
    tool: z
      .string()
      .min(1)
      .max(L.toolName)
      .optional()
      .describe('call_tool only: the exact name of one of your tools.'),
    arguments: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('call_tool only: the arguments of that call, as an object.'),
    open: z
      .string()
      .min(1)
      .max(L.target)
      .optional()
      .describe('open only: an in-app path from the list, or an https link.'),
  })
  .strict();

const fieldSchema: z.ZodObject<{ label: z.ZodString }, z.core.$strict> = z
  .object({
    label: z.string().min(1).max(L.fieldLabel).describe('What the person is asked to type.'),
  })
  .strict();

export const presentCardToolSchema: z.ZodObject<
  {
    title: z.ZodString;
    body: z.ZodOptional<z.ZodString>;
    buttons: z.ZodArray<typeof buttonSchema>;
    fields: z.ZodOptional<z.ZodArray<typeof fieldSchema>>;
    wait: z.ZodOptional<z.ZodBoolean>;
  },
  z.core.$strict
> = z
  .object({
    title: z
      .string()
      .min(1)
      .max(L.title)
      .describe(`The card's title. At most ${L.title} characters.`),
    body: z
      .string()
      .max(L.body)
      .optional()
      .describe(`Markdown note: emphasis, a short list and links. At most ${L.body} characters.`),
    buttons: z.array(buttonSchema).min(1).max(L.buttons).describe(`One to ${L.buttons} buttons.`),
    fields: z
      .array(fieldSchema)
      .max(L.fields)
      .optional()
      .describe(
        `Optional short text inputs, at most ${L.fields}; their values come back in the result.`,
      ),
    wait: z.boolean().optional().describe('Stop until a button is pressed (default true).'),
  })
  .strict();

export type PresentCardToolInput = z.infer<typeof presentCardToolSchema>;

/** A card the model wrote that cannot be shown; the message goes back to the model as the tool's error. */
export class PresentCardError extends Error {}

/**
 * Check a card against what the voice may do and turn it into the stored shape. Nothing on a button acts by itself, so this is
 * where a button the voice could not honour is refused: a `call_tool` naming a tool the voice does not hold, an `open` outside the
 * table or with a `javascript:` link, a field on an effect that has none.
 *
 * @param heldToolNames the tools the voice mounts at this run (its eager and deferred tools).
 */
export function normalizeCard(
  input: PresentCardToolInput,
  heldToolNames: ReadonlySet<string>,
): PresentedCard {
  const buttons: PresentedCardButton[] = input.buttons.map((button, index) => {
    const id = `b${index + 1}`;
    const base = { id, effect: button.effect, label: button.label } as const;
    if (button.effect === 'call_tool') {
      if (button.open != null) {
        throw new PresentCardError(
          `Button "${button.label}": call_tool takes a tool and arguments, not open.`,
        );
      }
      if (button.tool == null) {
        throw new PresentCardError(`Button "${button.label}": call_tool needs the name of a tool.`);
      }
      if (!heldToolNames.has(button.tool)) {
        throw new PresentCardError(
          `Button "${button.label}": "${button.tool}" is not a tool you hold, so a card cannot call it.`,
        );
      }
      const args = button.arguments ?? {};
      if (JSON.stringify(args).length > L.argsJson) {
        throw new PresentCardError(
          `Button "${button.label}": the arguments are longer than ${L.argsJson} characters.`,
        );
      }
      return { ...base, target: button.tool, args };
    }
    if (button.tool != null || button.arguments != null) {
      throw new PresentCardError(
        `Button "${button.label}": only call_tool takes a tool or arguments.`,
      );
    }
    if (button.effect === 'open') {
      const target = resolveOpenTarget(button.open);
      if (target == null) {
        throw new PresentCardError(
          `Button "${button.label}": open takes one of the app's paths or an https link with no credentials.`,
        );
      }
      return { ...base, target: target.href };
    }
    if (button.open != null) {
      throw new PresentCardError(`Button "${button.label}": only open takes a path or link.`);
    }
    return base;
  });
  return {
    title: input.title,
    body: input.body ?? '',
    buttons,
    fields: (input.fields ?? []).map((field, index) => ({
      id: `f${index + 1}`,
      label: field.label,
    })),
    wait: input.wait !== false,
  };
}

/**
 * The card as the `ask_user_question` batch the run pauses on. Question `card` is the choice (its options are the buttons, the
 * value of each the button's id) and each field is one more question. The effects ride on the options so the head draws them; the
 * head never reads them back, the tool does, from this call's own arguments, so a click cannot change what a button does.
 */
export interface PresentCardQuestion {
  id: string;
  header?: string;
  question: string;
  kind?: typeof PRESENT_CARD_TOOL_NAME;
  options?: Array<{
    label: string;
    value: string;
    effect: string;
    target?: string;
    args?: Record<string, unknown>;
  }>;
}

export function cardAsQuestions(card: PresentedCard): { questions: PresentCardQuestion[] } {
  return {
    questions: [
      {
        id: PRESENT_CARD_QUESTION_ID,
        header: card.title,
        question: card.body !== '' ? card.body : card.title,
        kind: PRESENT_CARD_TOOL_NAME,
        options: card.buttons.map((button) => ({
          label: button.label,
          value: button.id,
          effect: button.effect,
          ...(button.target != null && { target: button.target }),
          ...(button.args != null && { args: button.args }),
        })),
      },
      ...card.fields.map((field) => ({ id: field.id, question: field.label })),
    ],
  };
}

/** What the model reads once the person pressed a button, built from the stored card and nothing the click carried but its id. */
export function cardOutcome(card: PresentedCard, answers: Record<string, string>): string {
  const chosen = card.buttons.find((button) => button.id === answers[PRESENT_CARD_QUESTION_ID]);
  if (chosen == null) {
    return JSON.stringify({
      card: card.title,
      chosen: null,
      next: 'No button of the card was pressed. Carry on without it.',
    });
  }
  const fields = Object.fromEntries(
    card.fields.flatMap((field) => {
      const value = answers[field.id];
      return typeof value === 'string' && value !== PRESENT_CARD_EMPTY_FIELD
        ? [[field.label, value]]
        : [];
    }),
  );
  const chosenOut = { id: chosen.id, effect: chosen.effect, label: chosen.label };
  const withFields = Object.keys(fields).length > 0 ? { fields } : {};
  if (chosen.effect === 'call_tool') {
    return JSON.stringify({
      card: card.title,
      chosen: { ...chosenOut, tool: chosen.target, arguments: chosen.args ?? {} },
      ...withFields,
      next:
        `The person pressed a button that asks you to call "${chosen.target}" with exactly these arguments. Make that call now ` +
        'like any other call: if the tool asks for approval the person is asked again, and this press is not that approval.',
    });
  }
  const nextByEffect: Record<string, string> = {
    dismiss: 'The person closed the card. Do nothing further for it.',
    reply:
      'The person answered with the label of the button they pressed. Treat it as their reply.',
    open: 'The person opened the link; nothing else was asked of you.',
  };
  const next = nextByEffect[chosen.effect];
  return JSON.stringify({ card: card.title, chosen: chosenOut, ...withFields, next });
}

/**
 * The `present_card` tool. With `wait` it pauses the run on the same interrupt and resume path as `ask_user_question` (the tool
 * body re-runs from the top on the resume pass, so the card is rebuilt from the call's own checkpointed arguments and the click is
 * read against it); without it the card is shown and the run goes on. It never calls a tool itself: a `call_tool` press comes back
 * as a message that asks the model for an ordinary call, which meets the voice's mounts, `approval.ask`, `writeTools` and the
 * browser hook like any call the model makes (LOR-996).
 *
 * @param heldToolNames the names of the tools the voice holds, read when the card is shown.
 */
export function createPresentCardTool(
  heldToolNames: ReadonlySet<string>,
  validationErrorsByToolCallId?: Map<string, ToolInputValidationError>,
): DynamicStructuredTool<typeof presentCardToolSchema> {
  const cardTool = tool(
    async (input: PresentCardToolInput, config?: { toolCall?: { id?: string } }) => {
      const card = normalizeCard(input, heldToolNames);
      if (!card.wait) {
        return JSON.stringify({
          card: card.title,
          shown: true,
          next: 'The card is in the chat. Carry on.',
        });
      }
      const resolution = askUserQuestions(cardAsQuestions(card), {
        toolCallId: config?.toolCall?.id,
      });
      return cardOutcome(card, resolution.answers);
    },
    {
      name: PRESENT_CARD_TOOL_NAME,
      description: PRESENT_CARD_DESCRIPTION,
      schema: presentCardToolSchema,
    },
  );

  const invoke = cardTool.invoke.bind(cardTool);
  cardTool.invoke = (async (input, config) => {
    try {
      return await invoke(input, config);
    } catch (error) {
      const toolCallId =
        typeof input === 'object' && input != null && 'id' in input ? input.id : undefined;
      recordToolInputValidationError(validationErrorsByToolCallId, error, toolCallId);
      throw error;
    }
  }) as typeof cardTool.invoke;
  return cardTool;
}

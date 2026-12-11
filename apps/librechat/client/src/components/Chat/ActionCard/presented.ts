/**
 * The card a voice presented (`present_card`, LOR-995), read back from what the message holds: the live pause's questions, or the
 * tool call's stored arguments and output. The server checks a card before it is shown; the client checks the same rules again
 * (`isActionableCardButton`) because a card that does not wait is the model's own arguments, and a reload reads them from the
 * message, not from the server's check.
 */
import {
  PRESENT_CARD_EFFECTS,
  PRESENT_CARD_LIMITS,
  PRESENT_CARD_QUESTION_ID,
  PRESENT_CARD_TOOL_NAME,
  isActionableCardButton,
  resolveOpenTarget,
} from 'librechat-data-provider';
import type {
  PresentedCard,
  PresentedCardButton,
  PresentCardEffect,
} from 'librechat-data-provider';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const isEffect = (value: unknown): value is PresentCardEffect =>
  (PRESENT_CARD_EFFECTS as readonly unknown[]).includes(value);

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || value === '') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** A card from the `ask_user_question` batch the tool paused on: question `card` is the choice, the others are its fields. */
export function presentedFromQuestions(questions: unknown): PresentedCard | null {
  if (!Array.isArray(questions)) {
    return null;
  }
  const choice = questions.find(
    (item) =>
      isRecord(item) &&
      item.id === PRESENT_CARD_QUESTION_ID &&
      item.kind === PRESENT_CARD_TOOL_NAME,
  ) as Record<string, unknown> | undefined;
  if (choice == null || !Array.isArray(choice.options)) {
    return null;
  }
  const buttons: PresentedCardButton[] = [];
  for (const option of choice.options) {
    if (!isRecord(option) || !isEffect(option.effect)) {
      continue;
    }
    const id = text(option.value, 64);
    const label = text(option.label, PRESENT_CARD_LIMITS.label);
    if (id == null || label == null) {
      continue;
    }
    const button: PresentedCardButton = {
      id,
      effect: option.effect,
      label,
      ...(typeof option.target === 'string' && { target: option.target }),
      ...(isRecord(option.args) && { args: option.args }),
    };
    if (isActionableCardButton(button)) {
      buttons.push(button);
    }
  }
  if (buttons.length === 0) {
    return null;
  }
  const title = text(choice.header, PRESENT_CARD_LIMITS.title) ?? '';
  const body =
    typeof choice.question === 'string' && choice.question !== title ? choice.question : '';
  const fields = questions.flatMap((item) => {
    if (!isRecord(item) || item.id === PRESENT_CARD_QUESTION_ID) {
      return [];
    }
    const id = text(item.id, 64);
    const label = text(item.question, PRESENT_CARD_LIMITS.fieldLabel);
    return id != null && label != null ? [{ id, label }] : [];
  });
  return { title, body, buttons, fields, wait: true };
}

/** A card the model wrote and did not wait on: the tool's own arguments, read with the same rules as the server's. */
function presentedFromInput(input: unknown): PresentedCard | null {
  if (!isRecord(input) || !Array.isArray(input.buttons)) {
    return null;
  }
  const title = text(input.title, PRESENT_CARD_LIMITS.title);
  if (title == null) {
    return null;
  }
  const buttons: PresentedCardButton[] = [];
  for (const [index, raw] of input.buttons.slice(0, PRESENT_CARD_LIMITS.buttons).entries()) {
    if (!isRecord(raw) || !isEffect(raw.effect)) {
      continue;
    }
    const label = text(raw.label, PRESENT_CARD_LIMITS.label);
    if (label == null) {
      continue;
    }
    const id = `b${index + 1}`;
    let button: PresentedCardButton = { id, effect: raw.effect, label };
    if (raw.effect === 'call_tool') {
      button = {
        ...button,
        ...(typeof raw.tool === 'string' && { target: raw.tool }),
        args: isRecord(raw.arguments) ? raw.arguments : {},
      };
    } else if (raw.effect === 'open') {
      const target = resolveOpenTarget(raw.open);
      if (target != null) {
        button = { ...button, target: target.href };
      }
    }
    if (isActionableCardButton(button)) {
      buttons.push(button);
    }
  }
  if (buttons.length === 0) {
    return null;
  }
  return {
    title,
    body: typeof input.body === 'string' ? input.body.slice(0, PRESENT_CARD_LIMITS.body) : '',
    buttons,
    fields: [],
    wait: input.wait !== false,
  };
}

/** The card of a `present_card` tool call part: its stored arguments are the paused batch once the run paused, the model's input before. */
export function presentedFromArgs(args: unknown): PresentedCard | null {
  const parsed = parseJson(args);
  if (!isRecord(parsed)) {
    return null;
  }
  return parsed.questions != null
    ? presentedFromQuestions(parsed.questions)
    : presentedFromInput(parsed);
}

/**
 * The button an answered card records: the answer the person posted (`{ answers: { card: "b1" } }`, the stamp) or the tool's own
 * result (`{ chosen: { id } }`), whichever the part holds.
 */
export function chosenButtonId(output: unknown): string | undefined {
  const parsed = parseJson(output);
  if (!isRecord(parsed)) {
    return undefined;
  }
  const chosen = isRecord(parsed.chosen) ? parsed.chosen.id : undefined;
  if (typeof chosen === 'string') {
    return chosen;
  }
  const answers = isRecord(parsed.answers) ? parsed.answers[PRESENT_CARD_QUESTION_ID] : undefined;
  return typeof answers === 'string' ? answers : undefined;
}

/** A non-waiting card is drawn only once the tool confirmed it showed it: a card the server refused never gets buttons. */
export function wasShown(output: unknown): boolean {
  const parsed = parseJson(output);
  return isRecord(parsed) && parsed.shown === true;
}

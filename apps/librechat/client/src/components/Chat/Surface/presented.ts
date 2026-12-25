/**
 * TENANT-ONLY. The surface a voice presented (`present`), read back from what the message holds: the live pause's question, or the
 * tool call's stored arguments and output.
 */
import {
  PRESENT_FORM_ID,
  PRESENT_QUESTION_ID,
  PRESENT_TOOL_NAME,
  applyValues,
  presentSurface,
  readSurface,
  splitKey,
  visibleText,
} from 'librechat-data-provider';
import type { SurfaceDocument } from 'librechat-data-provider';

export interface Presented {
  document: SurfaceDocument;
  wait: boolean;
  /** The pause asks for what the person filled in beside the button they pressed. */
  hasForm: boolean;
}

export interface Press {
  id: string;
  label: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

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

/** The batch a `present` call paused on: question `card` carries the surface the tool checked. */
export function presentedFromQuestions(questions: unknown): Presented | null {
  if (!Array.isArray(questions)) {
    return null;
  }
  const items = questions.filter(isRecord);
  const card = items.find(
    (item) => item.id === PRESENT_QUESTION_ID && item.kind === PRESENT_TOOL_NAME,
  );
  if (card == null || !isRecord(card.surface) || !Array.isArray(card.surface.messages)) {
    return null;
  }
  return {
    document: card.surface as unknown as SurfaceDocument,
    wait: true,
    hasForm: items.some((item) => item.id === PRESENT_FORM_ID),
  };
}

/** A call's stored arguments: the paused batch once the run paused, the model's input before and for a surface that does not wait. */
export function presentedFromArgs(args: unknown): Presented | null {
  const parsed = parseJson(args);
  if (!isRecord(parsed)) {
    return null;
  }
  if (parsed.questions != null && parsed.components == null) {
    return presentedFromQuestions(parsed.questions);
  }
  const presented = presentSurface(parsed);
  return presented == null
    ? null
    : { document: presented.document, wait: presented.wait, hasForm: false };
}

/** What a button is called, for a record that holds only its key. */
function labelOf(document: SurfaceDocument, key: string): string {
  const read = readSurface(document);
  if (!read.ok) {
    return '';
  }
  const { id, scope } = splitKey(key);
  const child = read.surface.components.get(id)?.child;
  return typeof child === 'string'
    ? visibleText(read.surface, child, read.surface.data, scope)
    : '';
}

/**
 * The button an answered surface records: the tool's own result (`{ pressed: { id, label } }`) or the answer the person posted
 * (`{ answers: { card } }`, the stamp), whichever the part holds.
 */
export function pressOf(output: unknown, document: SurfaceDocument): Press | null {
  const parsed = parseJson(output);
  if (!isRecord(parsed)) {
    return null;
  }
  if ('pressed' in parsed) {
    const pressed = parsed.pressed;
    return isRecord(pressed) && typeof pressed.id === 'string'
      ? { id: pressed.id, label: typeof pressed.label === 'string' ? pressed.label : '' }
      : null;
  }
  const key = isRecord(parsed.answers) ? parsed.answers[PRESENT_QUESTION_ID] : undefined;
  return typeof key === 'string' ? { id: key, label: labelOf(document, key) } : null;
}

/** What the person filled in and when they pressed, as far as the stored answer says. */
export function filledOf(output: unknown): { values: Record<string, unknown>; at?: Date } {
  const parsed = parseJson(output);
  if (!isRecord(parsed)) {
    return { values: {} };
  }
  const posted = isRecord(parsed.answers) ? parsed.answers[PRESENT_FORM_ID] : undefined;
  const form = parseJson(posted);
  const values = isRecord(parsed.values) ? parsed.values : form;
  const at = typeof parsed.answeredAt === 'string' ? new Date(parsed.answeredAt) : undefined;
  return { values: isRecord(values) ? values : {}, ...(at && { at }) };
}

/** The surface as the person left it: what they typed and chose, in place of what it started with. */
export function answeredDocument(
  document: SurfaceDocument,
  values: Record<string, unknown>,
): SurfaceDocument {
  const read = readSurface(document);
  if (!read.ok || Object.keys(values).length === 0) {
    return document;
  }
  const applied = applyValues(read.surface, read.surface.data, values);
  return {
    ...document,
    messages: document.messages.map((message) => {
      const created = isRecord(message) ? message.createSurface : undefined;
      if (!isRecord(message) || !isRecord(created) || !Array.isArray(created.components)) {
        return message;
      }
      return {
        ...message,
        createSurface: {
          ...created,
          dataModel: applied.data,
          /** A field with no path of its own holds its value on the component. */
          components: created.components.map((component: unknown) => {
            if (!isRecord(component)) {
              return component;
            }
            const typed = applied.local[String(component.id)];
            if (typed === undefined) {
              return component;
            }
            const held = component.component === 'vera.MessageDraft' ? 'body' : 'value';
            return { ...component, [held]: typed };
          }),
        },
      };
    }),
  };
}

/** A surface that does not wait is drawn only as the tool confirmed it: with its buttons, or, refused twice, as its text. */
export function shownAs(output: unknown): 'surface' | 'text' | null {
  const parsed = parseJson(output);
  if (!isRecord(parsed)) {
    return null;
  }
  if (parsed.shown === true) {
    return 'surface';
  }
  return parsed.shown === 'text' ? 'text' : null;
}

/** The words of a call saved by the card this tool replaced, so a chat that holds one still shows what it said. */
export function retiredCardText(args: unknown): { title: string; body: string } | null {
  const parsed = parseJson(args);
  if (!isRecord(parsed)) {
    return null;
  }
  const asked = Array.isArray(parsed.questions) ? parsed.questions.find(isRecord) : undefined;
  const title = asked?.header ?? parsed.title;
  const body = asked?.question ?? parsed.body;
  const words = {
    title: typeof title === 'string' ? title : '',
    body: typeof body === 'string' && body !== title ? body : '',
  };
  return words.title === '' && words.body === '' ? null : words;
}

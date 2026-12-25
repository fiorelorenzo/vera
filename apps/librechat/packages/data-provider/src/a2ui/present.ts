/**
 * The surface a voice presents (`present`): what the model writes, turned into the document the head draws. The server builds it to
 * check it and to read the answer, the head builds it again from the call's stored arguments, so both see the same surface. Pure.
 */
import { A2UI_VERSION, SURFACE_INPUTS, SURFACE_LIMITS, VERA_CATALOG_ID } from './catalog';
import { hasKey, isObject } from './data';
import type { SurfaceDocument } from './document';

export const PRESENT_TOOL_NAME = 'present';
/** The question the press rides in, and the one the filled-in values ride in, of the pause a waiting surface is. */
export const PRESENT_QUESTION_ID = 'card';
export const PRESENT_FORM_ID = 'form';

export const PRESENT_LIMITS = {
  title: SURFACE_LIMITS.title,
  questions: 3,
  options: 8,
  label: 120,
  fallback: 2_000,
  argsJson: 4_000,
} as const;

/** What a button of a voice's surface may do. It can never approve, decline or send what is held for the person. */
export const PRESENT_ACTIONS = ['answer', 'open', 'call_tool', 'dismiss'] as const;

/** The button added to a surface that waits and has none; the chat names it for what it sends. */
export const PRESENT_SEND_ID = '_send';

export interface PresentedQuestion {
  id: string;
  label: string;
}

export interface PresentedSurface {
  document: SurfaceDocument;
  /** The run stops until the person presses a button. */
  wait: boolean;
  questions: PresentedQuestion[];
}

/**
 * A message draft is only shown: nothing is sent from a surface, the approval card of the sending tool is where a message is read,
 * changed and sent. So a surface with a draft never waits, gets no button and its draft takes no edit.
 */
export const isDraft = (component: unknown): boolean =>
  isObject(component) && component.component === 'vera.MessageDraft';

const buttonName = (component: unknown): unknown => {
  if (!isObject(component) || !isObject(component.action) || !isObject(component.action.event)) {
    return undefined;
  }
  return component.action.event.name;
};

function questionComponents(value: unknown): {
  components: Array<Record<string, unknown>>;
  questions: PresentedQuestion[];
} {
  const components: Array<Record<string, unknown>> = [];
  const questions: PresentedQuestion[] = [];
  for (const question of Array.isArray(value) ? value.slice(0, PRESENT_LIMITS.questions) : []) {
    if (!isObject(question) || typeof question.label !== 'string' || question.label === '') {
      continue;
    }
    const id = `_q${questions.length + 1}`;
    const label = question.label.slice(0, PRESENT_LIMITS.label);
    const options = Array.isArray(question.options)
      ? question.options
          .filter((option): option is string => typeof option === 'string' && option !== '')
          .slice(0, PRESENT_LIMITS.options)
      : [];
    components.push(
      options.length > 0
        ? {
            id,
            component: 'ChoicePicker',
            label,
            displayStyle: 'chips',
            options: options.map((option) => ({ label: option, value: option })),
            value: [],
          }
        : { id, component: 'TextField', label, value: '' },
    );
    questions.push({ id, label });
  }
  return { components, questions };
}

/** The words of a surface, for where it cannot be drawn: its literal texts, preview titles and questions. */
function wordsOf(title: string, components: unknown[]): string {
  const lines = [title];
  for (const component of components) {
    if (!isObject(component)) {
      continue;
    }
    for (const prop of ['text', 'title', 'subtitle', 'label', 'body']) {
      const value = component[prop];
      if (typeof value === 'string' && value !== '') {
        lines.push(value);
      }
    }
  }
  return lines.filter(Boolean).join('\n').slice(0, PRESENT_LIMITS.fallback);
}

/** The surface a call's arguments describe, or null when they are not a surface at all. Whether it is a sound one is `readSurface`. */
export function presentSurface(input: unknown): PresentedSurface | null {
  if (!isObject(input) || !Array.isArray(input.components)) {
    return null;
  }
  const title = typeof input.title === 'string' ? input.title.slice(0, PRESENT_LIMITS.title) : '';
  const asked = questionComponents(input.questions);
  const drafts = input.components.some(isDraft);
  let components: unknown[] = drafts
    ? input.components.map((component) =>
        isDraft(component)
          ? { ...(component as Record<string, unknown>), editable: false }
          : component,
      )
    : input.components;
  const names = components.map(buttonName);
  const answers = names.some((name) => name === 'answer' || name === 'call_tool');
  const fills = components.some(
    (component) =>
      isObject(component) &&
      typeof component.component === 'string' &&
      hasKey(SURFACE_INPUTS, component.component) &&
      (component.component !== 'vera.Gallery' || component.value !== undefined) &&
      !isDraft(component),
  );
  const asks = answers || fills || asked.questions.length > 0;
  const wait = !drafts && (typeof input.wait === 'boolean' ? input.wait : asks);
  /** A surface that waits needs a way to answer it. */
  const send = wait && !answers && !names.includes('dismiss');
  const added = [
    ...asked.components,
    ...(send
      ? [
          {
            id: PRESENT_SEND_ID,
            component: 'Button',
            child: '_sendText',
            variant: 'primary',
            action: { event: { name: 'answer' } },
          },
          { id: '_sendText', component: 'Text', text: 'Send' },
        ]
      : []),
  ];
  const rooted = components.some((component) => isObject(component) && component.id === 'root');
  if (added.length > 0 && rooted) {
    components = [
      {
        id: 'root',
        component: 'Column',
        children: [
          '_main',
          ...asked.components.map((c) => c.id),
          ...(send ? [PRESENT_SEND_ID] : []),
        ],
      },
      ...components.map((component) =>
        isObject(component) && component.id === 'root' ? { ...component, id: '_main' } : component,
      ),
      ...added,
    ];
  }
  return {
    wait,
    questions: asked.questions,
    document: {
      title,
      fallback:
        typeof input.fallback === 'string' && input.fallback !== ''
          ? input.fallback.slice(0, PRESENT_LIMITS.fallback)
          : wordsOf(title, input.components.concat(asked.components)),
      messages: [
        {
          version: A2UI_VERSION,
          createSurface: {
            surfaceId: 'surface',
            catalogId: VERA_CATALOG_ID,
            components,
            ...(input.data !== undefined && { dataModel: input.data }),
            ...(input.refs !== undefined && {
              metadata: { extensions: { vera_refs: input.refs } },
            }),
          },
        },
      ],
    },
  };
}

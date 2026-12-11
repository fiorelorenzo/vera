/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What the agent's own question is, to a person (LOR-1117). omp's `ask` tool puts one HTML `<form>` of plain semantic HTML to its host
 * (`docs/rpc.md` of omp, "Extension UI Sub-Protocol", the `form` request); the dispatch supervisor keeps it whole in an `ask` gate and the
 * panel reads it here: the form is parsed into blocks of text and controls (a group of radios or checkboxes, a select, a text field, a deck of
 * yes-or-no cards), the person fills them in the panel's own components, and `buildAskData` writes the answer as the form's data, the way a
 * browser submits it and omp reads it (`HtmlFormValue`).
 *
 * The agent's HTML is untrusted and is never put in the page: `DOMParser` does not run a script or load an image, and only the text,
 * the names and the values of what it finds are read out. A picture is its `alt`, a drawing is nothing.
 *
 * Pure but for `DOMParser`, so each rule is a unit test. The rules follow omp's own (`tools/html-form/parse.ts`, `data.ts`): one question is one
 * `name`; radio and checkbox groups of two or more options also take a free-text "Other" answer unless they have one; a group of one checkbox
 * is a lone checkbox; a checkbox group or a `select multiple` answers a list; a number field answers a number; hidden fields keep their value;
 * a card of a `booldeck` answers true or false and is left out when skipped.
 */

export interface AskOption {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

/** A question with options: one `name`. `list` is a `<select>`; `multi` answers a list of values. */
export interface AskChoice {
  kind: 'choice';
  name: string;
  /** The `<legend>` of its fieldset, else the paragraph right before it. */
  label: string | null;
  multi: boolean;
  list: boolean;
  options: AskOption[];
  required: boolean;
  /** Offers a free-text "Other": a radio or checkbox group of two or more options with none labelled Other. */
  other: boolean;
}

export type AskFieldType = 'text' | 'number' | 'date' | 'email' | 'url' | 'textarea';

/** A field to type in: a text, number, date, email or url input, or a textarea. */
export interface AskField {
  kind: 'field';
  name: string;
  label: string;
  type: AskFieldType;
  value: string;
  placeholder: string | null;
  required: boolean;
  min: number | null;
  max: number | null;
  minLength: number | null;
  maxLength: number | null;
  pattern: string | null;
}

export interface AskDeck {
  kind: 'deck';
  yes: string;
  no: string;
  cards: { name: string; text: string }[];
}

export type AskBlock =
  | { kind: 'text'; text: string; pre: boolean }
  | AskChoice
  | AskField
  | AskDeck;

export interface ParsedAskForm {
  blocks: AskBlock[];
  /** Hidden fields: submitted as they are. */
  hidden: Record<string, string>;
}

/** The elements whose text is a block of its own. */
const TEXT_BLOCK: Record<string, true> = {
  p: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  blockquote: true,
  figcaption: true,
  summary: true,
  dt: true,
  dd: true,
  caption: true,
  pre: true,
  ul: true,
  ol: true,
  table: true,
  img: true,
  div: true,
  section: true,
  details: true,
  li: true,
};
/** What is never read: it runs, styles or draws. */
const SKIP: Record<string, true> = {
  script: true,
  style: true,
  template: true,
  svg: true,
  canvas: true,
  noscript: true,
};
const CONTROLS = 'input, select, textarea, booldeck';
const CONTROL_TAGS: Record<string, true> = {
  input: true,
  select: true,
  textarea: true,
  booldeck: true,
};

const squash = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const num = (v: string | null): number | null => {
  if (v == null || v.trim() === '') {
    return null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The text of an element without the controls inside it (a label's words, not its select's options). */
function ownText(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('input, select, textarea, script, style, svg').forEach((n) => n.remove());
  return squash(clone.textContent);
}

/** The text of an element that holds no control, as a reader sees it: a list a line per item, a table a line per row. */
function blockText(el: Element, tag: string): { text: string; pre: boolean } {
  if (tag === 'pre') {
    return { text: (el.textContent ?? '').replace(/^\n+|\s+$/g, ''), pre: true };
  }
  if (tag === 'ul' || tag === 'ol') {
    const lines = [...el.querySelectorAll(':scope > li')].map(
      (li) => `• ${squash(li.textContent)}`,
    );
    return { text: lines.join('\n'), pre: false };
  }
  if (tag === 'table') {
    const lines = [...el.querySelectorAll('tr')].map((tr) =>
      [...tr.querySelectorAll('th, td')].map((c) => squash(c.textContent)).join(' | '),
    );
    return { text: lines.join('\n'), pre: false };
  }
  if (tag === 'img') {
    const alt = squash(el.getAttribute('alt'));
    return { text: alt, pre: false };
  }
  return { text: squash(el.textContent), pre: false };
}

/** Reads the agent's form into what a panel draws. Returns no blocks for a form with nothing to show or to fill in. */
export function parseAskForm(html: string): ParsedAskForm {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector('form') ?? doc.body;
  const blocks: AskBlock[] = [];
  const hidden: Record<string, string> = {};
  const groups = new Map<string, AskChoice>();
  const labelFor = new Map<string, string>();
  doc.querySelectorAll('label[for]').forEach((l) => {
    const id = l.getAttribute('for');
    if (id) {
      labelFor.set(id, ownText(l));
    }
  });

  const pushText = (text: string, pre = false) => {
    if (text.trim() !== '') {
      blocks.push({ kind: 'text', text, pre });
    }
  };

  /** The question of a group with no legend: the short paragraph that leads straight into it. */
  const leadOf = (): string | null => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'text' && !last.pre && last.text.length <= 240) {
      blocks.pop();
      return last.text;
    }
    return null;
  };

  const group = (
    name: string,
    make: () => Omit<AskChoice, 'kind' | 'name' | 'label'>,
    legend: string | null,
  ) => {
    let g = groups.get(name);
    if (!g) {
      g = { ...make(), kind: 'choice', name, label: legend ?? leadOf() };
      groups.set(name, g);
      blocks.push(g);
    }
    return g;
  };

  const optionOf = (input: HTMLInputElement, label: string): AskOption => ({
    value: input.getAttribute('value') ?? 'on',
    label: label || input.getAttribute('value') || input.name,
    checked: input.hasAttribute('checked'),
    disabled: input.hasAttribute('disabled'),
  });

  const handleInput = (input: HTMLInputElement, label: string, legend: string | null) => {
    const type = (input.getAttribute('type') ?? 'text').toLowerCase();
    const name = input.getAttribute('name') ?? '';
    if (type === 'hidden') {
      if (name) {
        hidden[name] = input.getAttribute('value') ?? '';
      }
      return;
    }
    if (!name || ['submit', 'button', 'reset', 'image', 'file', 'password'].includes(type)) {
      return;
    }
    if (type === 'radio' || type === 'checkbox') {
      const g = group(
        name,
        () => ({
          multi: type === 'checkbox',
          list: false,
          options: [],
          required: false,
          other: false,
        }),
        legend,
      );
      g.options.push(optionOf(input, label || labelFor.get(input.id) || ''));
      g.required = g.required || input.hasAttribute('required');
      return;
    }
    let fieldType: AskFieldType = 'text';
    if (type === 'number' || type === 'range') {
      fieldType = 'number';
    } else if (type === 'date' || type === 'email' || type === 'url') {
      fieldType = type;
    }
    blocks.push({
      kind: 'field',
      name,
      label:
        label ||
        labelFor.get(input.id) ||
        squash(input.getAttribute('aria-label')) ||
        squash(input.getAttribute('placeholder')) ||
        name,
      type: fieldType,
      value: input.getAttribute('value') ?? '',
      placeholder: squash(input.getAttribute('placeholder')) || null,
      required: input.hasAttribute('required'),
      min: num(input.getAttribute('min')),
      max: num(input.getAttribute('max')),
      minLength: num(input.getAttribute('minlength')),
      maxLength: num(input.getAttribute('maxlength')),
      pattern: input.getAttribute('pattern'),
    });
  };

  const handleSelect = (select: HTMLSelectElement, label: string, legend: string | null) => {
    const name = select.getAttribute('name') ?? '';
    if (!name) {
      return;
    }
    const options: AskOption[] = [...select.querySelectorAll('option')]
      .filter((o) => (o.getAttribute('value') ?? o.textContent ?? '') !== '')
      .map((o) => ({
        value: o.getAttribute('value') ?? squash(o.textContent),
        label: squash(o.textContent),
        checked: o.hasAttribute('selected'),
        disabled: o.hasAttribute('disabled'),
      }));
    group(
      name,
      () => ({
        multi: select.hasAttribute('multiple'),
        list: true,
        options,
        required: select.hasAttribute('required'),
        other: false,
      }),
      label || legend,
    );
  };

  const handleTextarea = (area: HTMLTextAreaElement, label: string) => {
    const name = area.getAttribute('name') ?? '';
    if (!name) {
      return;
    }
    blocks.push({
      kind: 'field',
      name,
      label: label || labelFor.get(area.id) || squash(area.getAttribute('placeholder')) || name,
      type: 'textarea',
      value: area.textContent ?? '',
      placeholder: squash(area.getAttribute('placeholder')) || null,
      required: area.hasAttribute('required'),
      min: null,
      max: null,
      minLength: num(area.getAttribute('minlength')),
      maxLength: num(area.getAttribute('maxlength')),
      pattern: null,
    });
  };

  const handleDeck = (deck: Element) => {
    const cards = [...deck.querySelectorAll('card')]
      .map((card) => {
        const lead = card.querySelector('p, h1, h2, h3, h4, h5, h6');
        const text = squash(lead?.textContent) || ownText(card);
        return { name: card.getAttribute('name') ?? '', text };
      })
      .filter((c) => c.name !== '');
    if (cards.length) {
      blocks.push({
        kind: 'deck',
        yes: squash(deck.getAttribute('yes')) || '',
        no: squash(deck.getAttribute('no')) || '',
        cards,
      });
    }
  };

  /** One control and the words around it: a label's own text names a field and is an option's label. */
  const handleControl = (el: Element, label: string, legend: string | null) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      handleInput(el as HTMLInputElement, label, legend);
    } else if (tag === 'select') {
      handleSelect(el as HTMLSelectElement, label, legend);
    } else if (tag === 'textarea') {
      handleTextarea(el as HTMLTextAreaElement, label);
    } else if (tag === 'booldeck') {
      handleDeck(el);
    }
  };

  const walk = (node: Node, legend: string | null) => {
    let inline = '';
    const flush = () => {
      pushText(squash(inline));
      inline = '';
    };
    node.childNodes.forEach((child) => {
      if (child.nodeType === 3) {
        inline += child.textContent ?? '';
        return;
      }
      if (child.nodeType !== 1) {
        return;
      }
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      if (SKIP[tag]) {
        return;
      }
      if (tag === 'br') {
        inline += ' ';
        return;
      }
      if (tag === 'label') {
        if (el.querySelector(CONTROLS)) {
          flush();
          const own = ownText(el);
          el.querySelectorAll(CONTROLS).forEach((c) => handleControl(c, own, legend));
        } else if (
          !(el.getAttribute('for') && doc.getElementById(el.getAttribute('for') as string))
        ) {
          // A label of a control elsewhere is that control's words (`labelFor`), not a line of its own.
          inline += ` ${ownText(el)} `;
        }
        return;
      }
      if (CONTROL_TAGS[tag]) {
        flush();
        handleControl(el, '', legend);
        return;
      }
      if (tag === 'fieldset') {
        flush();
        const own = squash(el.querySelector(':scope > legend')?.textContent) || null;
        if (el.querySelector(CONTROLS)) {
          walk(el, own ?? legend);
        } else {
          pushText(blockText(el, tag).text);
        }
        return;
      }
      if (tag === 'legend') {
        return;
      }
      const hasControls = el.querySelector(CONTROLS) != null;
      if (hasControls) {
        flush();
        walk(el, legend);
        return;
      }
      if (TEXT_BLOCK[tag]) {
        flush();
        const { text, pre } = blockText(el, tag);
        pushText(text, pre);
        return;
      }
      inline += ` ${squash(el.textContent)} `;
    });
    flush();
  };
  walk(root, null);

  for (const block of blocks) {
    if (block.kind === 'choice') {
      block.other =
        !block.list &&
        block.options.length >= 2 &&
        !block.options.some((o) => /^other$/i.test(o.label.trim()));
    }
  }
  return { blocks, hidden };
}

/** What the person has filled in, by control name. */
export interface AskState {
  /** A single choice's value, or a text field's text. */
  single: Record<string, string>;
  /** A multiple choice's values. */
  multi: Record<string, string[]>;
  /** The "Other" text of a group, and whether "Other" is the one picked (a radio) or ticked (a checkbox). */
  other: Record<string, { on: boolean; text: string }>;
  /** A card's answer: absent is skipped. */
  deck: Record<string, boolean>;
}

/** The form as the agent preselected it: what is `checked`, `selected` or has a `value`. */
export function initialAskState(form: ParsedAskForm): AskState {
  const state: AskState = { single: {}, multi: {}, other: {}, deck: {} };
  for (const block of form.blocks) {
    if (block.kind === 'field') {
      state.single[block.name] = block.value;
    } else if (block.kind === 'choice') {
      const picked = block.options.filter((o) => o.checked && !o.disabled).map((o) => o.value);
      if (block.multi) {
        state.multi[block.name] = picked;
      } else {
        state.single[block.name] = picked[0] ?? '';
      }
      state.other[block.name] = { on: false, text: '' };
    }
  }
  return state;
}

/** A one-of group answers one value; a many-of group (or a `select multiple`) a list; a group of one checkbox is a lone checkbox and answers like one. */
export const answersList = (choice: AskChoice): boolean =>
  choice.multi && (choice.list || choice.options.length >= 2);

/** What is wrong with one control, as a code the view words: `required`, `number`, `min`, `max`, `minlength`, `maxlength`, `pattern`, `email`, `url`. */
export type AskProblem =
  | 'required'
  | 'number'
  | 'min'
  | 'max'
  | 'minlength'
  | 'maxlength'
  | 'pattern'
  | 'email'
  | 'url';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fieldProblem(field: AskField, raw: string): AskProblem | null {
  const text = raw;
  if (text.trim() === '') {
    return field.required ? 'required' : null;
  }
  if (field.type === 'number') {
    const n = Number(text);
    if (!Number.isFinite(n)) {
      return 'number';
    }
    if (field.min != null && n < field.min) {
      return 'min';
    }
    if (field.max != null && n > field.max) {
      return 'max';
    }
  }
  if (field.type === 'email' && !EMAIL.test(text)) {
    return 'email';
  }
  if (field.type === 'url') {
    try {
      new URL(text);
    } catch {
      return 'url';
    }
  }
  if (field.minLength != null && text.length < field.minLength) {
    return 'minlength';
  }
  if (field.maxLength != null && text.length > field.maxLength) {
    return 'maxlength';
  }
  if (field.pattern) {
    try {
      if (!new RegExp(`^(?:${field.pattern})$`).test(text)) {
        return 'pattern';
      }
    } catch {
      // an invalid pattern is ignored, as omp ignores it
    }
  }
  return null;
}

/** What the person must put right before the answers can be sent: omp fails the whole question on an answer that breaks the form's own limits, with no second round. */
export function askProblems(form: ParsedAskForm, state: AskState): Record<string, AskProblem> {
  const found: Record<string, AskProblem> = {};
  for (const block of form.blocks) {
    if (block.kind === 'field') {
      const problem = fieldProblem(block, state.single[block.name] ?? '');
      if (problem) {
        found[block.name] = problem;
      }
    } else if (block.kind === 'choice' && block.required) {
      const other = state.other[block.name];
      const otherText = other?.on ? other.text.trim() : '';
      const chosen = block.multi
        ? (state.multi[block.name] ?? []).length > 0
        : (state.single[block.name] ?? '') !== '';
      if (!chosen && otherText === '') {
        found[block.name] = 'required';
      }
    }
  }
  return found;
}

/** The answer as the form's data: what a browser would submit, in the shapes omp reads. */
export function buildAskData(
  form: ParsedAskForm,
  state: AskState,
): Record<string, string | number | boolean | string[]> {
  const data: Record<string, string | number | boolean | string[]> = { ...form.hidden };
  for (const block of form.blocks) {
    if (block.kind === 'field') {
      const text = state.single[block.name] ?? '';
      if (block.type === 'number') {
        if (text.trim() !== '') {
          data[block.name] = Number(text);
        }
      } else {
        data[block.name] = text;
      }
    } else if (block.kind === 'choice') {
      const other = state.other[block.name];
      const otherText = other?.on ? other.text.trim() : '';
      if (answersList(block)) {
        const values = [...(state.multi[block.name] ?? [])];
        if (otherText !== '' && !values.includes(otherText)) {
          values.push(otherText);
        }
        data[block.name] = values;
      } else if (block.multi) {
        // A group of one checkbox: its value when ticked, and nothing when not.
        const values = state.multi[block.name] ?? [];
        if (values.length) {
          data[block.name] = values[0];
        }
      } else {
        const picked = otherText !== '' ? otherText : (state.single[block.name] ?? '');
        if (picked !== '') {
          data[block.name] = picked;
        }
      }
    } else if (block.kind === 'deck') {
      for (const card of block.cards) {
        if (card.name in state.deck) {
          data[card.name] = state.deck[card.name];
        }
      }
    }
  }
  return data;
}

/** Whether the form has anything to answer: not only words (the agent told the person something) or nothing at all. */
export const hasControls = (form: ParsedAskForm): boolean =>
  form.blocks.some((b) => b.kind !== 'text');

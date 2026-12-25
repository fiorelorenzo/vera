/**
 * TENANT-ONLY. A message's text as its recipient will see it, on the card that approves the send. The words are a model's, so
 * nothing of them runs, fetches or hides: HTML is rebuilt from an allow-list into a sandboxed frame with no network, a link is
 * drawn without its address and every address is listed, and a chat's markers become elements, never markup.
 */
import { Fragment, useState } from 'react';

/** Elements kept as they are; any other is replaced by its children. */
const KEPT: Readonly<Record<string, true>> = Object.fromEntries(
  (
    'ADDRESS ARTICLE ASIDE B BLOCKQUOTE BR CAPTION CENTER CITE CODE DD DEL DIV DL DT EM FIGCAPTION FIGURE FOOTER H1 H2 H3 ' +
    'H4 H5 H6 HEADER HR I INS KBD LI MAIN MARK NAV OL P PRE Q S SECTION SMALL SPAN STRIKE STRONG SUB SUP TABLE TBODY TD ' +
    'TFOOT TH THEAD TR U UL'
  )
    .split(' ')
    .map((tag) => [tag, true]),
);
/** The only content no recipient reads. Every other element that is not kept gives up its text, so no word is left out. */
const DROPPED: Readonly<Record<string, true>> = {
  SCRIPT: true,
  STYLE: true,
  HEAD: true,
  TEMPLATE: true,
};
/** What a kept element may carry of its `style`: nothing that could hide a word or load an address. */
const STYLES = ['font-weight', 'font-style', 'text-decoration', 'text-align'];
/** Attributes of a control whose words the recipient reads in it. */
const CONTROL_WORDS = ['value', 'placeholder', 'alt'];

const COLOURS: Readonly<Record<string, string>> = {
  white: 'rgb(255,255,255)',
  '#fff': 'rgb(255,255,255)',
  '#ffffff': 'rgb(255,255,255)',
  black: 'rgb(0,0,0)',
  '#000': 'rgb(0,0,0)',
  '#000000': 'rgb(0,0,0)',
};

const colour = (value: string | null | undefined): string => {
  const compact = (value ?? '').replace(/\s/g, '').toLowerCase();
  return COLOURS[compact] ?? compact;
};

interface StyleRule {
  selector: string;
  style: CSSStyleDeclaration;
}

const declarations = (text: string): CSSStyleDeclaration => {
  const probe = document.createElement('span');
  probe.setAttribute('style', text);
  return probe.style;
};

/** The rules of the mail's own style sheets, read without applying them to anything. */
function styleRules(source: Document): StyleRule[] {
  const rules: StyleRule[] = [];
  for (const sheet of Array.from(source.querySelectorAll('style'))) {
    const text = (sheet.textContent ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      rules.push({ selector: selector.trim(), style: declarations(body) });
    }
  }
  return rules;
}

const isZero = (value: string): boolean => value !== '' && parseFloat(value) === 0;

/** The nearest ground colour set on the element or above it; a mail's page is white. */
function groundOf(element: Element): string {
  for (let at: Element | null = element; at != null; at = at.parentElement) {
    const { style } = at as HTMLElement;
    const set = style?.backgroundColor || style?.background || at.getAttribute('bgcolor');
    if (set) return colour(set);
  }
  return COLOURS.white;
}

/** Whether the mail's own markup or style keeps this element from being read, as far as that is cheap to tell. */
function isHidden(element: Element, rules: StyleRule[]): boolean {
  if (element.hasAttribute('hidden') || element.getAttribute('type') === 'hidden') return true;
  const styles = rules
    .filter(({ selector }) => {
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    })
    .map(({ style }) => style);
  const own = (element as HTMLElement).style;
  if (own) styles.push(own);
  return styles.some((style) => {
    const text = colour(style.color || element.getAttribute('color'));
    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      isZero(style.opacity) ||
      isZero(style.fontSize) ||
      (style.overflow === 'hidden' &&
        [style.width, style.height, style.maxWidth, style.maxHeight].some(isZero)) ||
      text === 'transparent' ||
      (text !== '' && text === colour(style.backgroundColor || groundOf(element)))
    );
  });
}

export interface MailLink {
  text: string;
  href: string;
}

const FRAME_HEAD = [
  '<!doctype html><meta charset="utf-8">',
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
  '<meta name="color-scheme" content="light">',
  '<style>html{background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;padding:8px;display:flow-root;overflow-wrap:anywhere}',
  'blockquote{margin:0 0 0 8px;padding-left:8px;border-left:2px solid GrayText}td,th{vertical-align:top;padding:2px 4px}',
  '[data-link]{color:LinkText;text-decoration:underline}</style>',
].join('');

export interface MailDocument {
  srcDoc: string;
  links: MailLink[];
  /** Some words the recipient will not see, or not at once, are on the card and marked. */
  hidden: boolean;
}

/** Null when the HTML cannot be read, so the caller shows its source. */
export function mailDocument(
  html: string,
  labels: { image: string; hidden: string },
  reveal: (text: string) => string,
  /** A chat that reads HTML keeps the message's own line breaks; a mail client folds them. */
  keepsBreaks = false,
): MailDocument | null {
  try {
    const source = new DOMParser().parseFromString(html, 'text/html');
    const target = document.implementation.createHTMLDocument('');
    const rules = styleRules(source);
    const links: MailLink[] = [];
    let hidden = false;
    const write = (into: Node, text: string) =>
      into.appendChild(target.createTextNode(reveal(text)));
    const copy = (from: Node, into: Node, marked: boolean): void => {
      if (from.nodeType === 3) {
        write(into, from.nodeValue ?? '');
        return;
      }
      if (from.nodeType === 8) {
        /* Outlook conditional comments are markup some clients render: write them out. */
        const data = from.nodeValue ?? '';
        if (/^\s*\[if\b/i.test(data)) write(into, `<!--${data}-->`);
        return;
      }
      if (from.nodeType !== 1) return;
      const element = from as Element;
      const tag = element.tagName.toUpperCase();
      if (DROPPED[tag] === true) return;
      const hides = !marked && isHidden(element, rules);
      const wrapper = (): Element => {
        const span = into.appendChild(target.createElement('span'));
        if (hides) span.setAttribute('data-hidden', '');
        return span;
      };
      if (hides) hidden = true;
      if (tag === 'IMG') {
        const named = [element.getAttribute('alt'), element.getAttribute('src')]
          .map((value) => value?.trim())
          .filter(Boolean)
          .join(' ');
        write(hides ? wrapper() : into, `[${labels.image} ${named}]`);
        return;
      }
      const href = tag === 'A' || tag === 'AREA' ? element.getAttribute('href')?.trim() : undefined;
      let parent: Node = into;
      if (href) {
        const link = wrapper();
        link.setAttribute('data-link', '');
        parent = link;
      } else if (KEPT[tag] === true) {
        const kept = target.createElement(tag.toLowerCase());
        const style = (element as HTMLElement).style;
        for (const name of STYLES) {
          const value = style?.getPropertyValue(name);
          if (value) kept.style.setProperty(name, value);
        }
        for (const name of ['colspan', 'rowspan']) {
          const value = element.getAttribute(name);
          if (value) kept.setAttribute(name, value);
        }
        if (hides) kept.setAttribute('data-hidden', '');
        parent = into.appendChild(kept);
      } else if (hides) {
        parent = wrapper();
      }
      for (const name of CONTROL_WORDS) {
        const value = tag === 'INPUT' ? element.getAttribute(name) : null;
        if (value) write(parent, `[${value}]`);
      }
      for (const name of ['action', 'formaction']) {
        const value = element.getAttribute(name)?.trim();
        if (value) write(parent, `[${name} ${value}] `);
      }
      element.childNodes.forEach((child) => copy(child, parent, marked || hides));
      if (href) {
        const text = parent.textContent?.trim() ?? '';
        if (text === '') write(parent, href);
        else if (text !== href) links.push({ text, href: reveal(href) });
      }
    };
    source.documentElement.childNodes.forEach((child) => copy(child, target.body, false));
    const styles = [
      `[data-hidden]::before{content:${JSON.stringify(`[${labels.hidden}] `).replace(/</g, '\\3c ')};color:GrayText;font-style:italic}`,
      '[data-hidden]{outline:1px dashed GrayText}',
      keepsBreaks ? 'body{white-space:pre-wrap}' : '',
    ].join('');
    return {
      srcDoc: `${FRAME_HEAD}<style>${styles}</style>${target.body.innerHTML}`,
      links,
      hidden,
    };
  } catch {
    return null;
  }
}

/** The frame takes its content's height, so the well around it decides what is folded. */
export function MailFrame({ srcDoc, title }: { srcDoc: string; title: string }) {
  const [height, setHeight] = useState(160);
  return (
    <iframe
      title={title}
      data-testid="message-body-frame"
      /* No scripts, forms or popups; same origin only so the height can be read. */
      sandbox="allow-same-origin"
      srcDoc={srcDoc}
      className="w-full rounded-md border-0"
      style={{ height }}
      onLoad={(event) => {
        const content = event.currentTarget.contentDocument;
        /* The body's height, not the root's: the root is never shorter than the frame it starts in. */
        if (content) setHeight(content.body.offsetHeight);
      }}
    />
  );
}

export type ChatDialect = 'whatsapp' | 'slack' | 'telegram-md';

/** A marker counts where it does not sit inside a word, as the chat apps read it; `within` is what it may reach across. */
const marked = (marker: string, within = '[\\s\\S]'): string => {
  /** The character itself, without the escape, for the two classes. */
  const char = marker.slice(-1);
  return `(?<![\\w${char}])${marker}(?=\\S)(${within}*?\\S)${marker}(?![\\w${char}])`;
};

type Mark = 'code' | 'strong' | 'em' | 's' | 'link' | 'url';

/** An address is left as written: its underscores and stars mark nothing. It comes first, with the code spans. */
const VERBATIM: Array<[Mark, string]> = [
  ['url', '(https?:\\/\\/[^\\s<>]+)'],
  ['code', '```([\\s\\S]+?)```'],
  ['code', '`([^`\\n]+)`'],
];
const MARKDOWN_LINK: [Mark, string] = ['link', '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)'];

const DIALECTS: Readonly<Record<ChatDialect, Array<[Mark, string]>>> = {
  /** WhatsApp's emphasis ends with its line. */
  whatsapp: [
    ...VERBATIM,
    ['strong', marked('\\*', '[^\\n]')],
    ['em', marked('_', '[^\\n]')],
    ['s', marked('~', '[^\\n]')],
  ],
  slack: [
    ...VERBATIM,
    MARKDOWN_LINK,
    ['strong', marked('\\*\\*')],
    ['strong', marked('__')],
    ['s', marked('~~')],
    ['em', marked('\\*')],
    ['em', marked('_')],
  ],
  'telegram-md': [
    ...VERBATIM,
    MARKDOWN_LINK,
    ['strong', marked('\\*\\*')],
    ['em', marked('__')],
    ['s', marked('~~')],
  ],
};

export function formatChat(text: string, dialect: ChatDialect): React.ReactNode {
  const rules = DIALECTS[dialect];
  const pattern = new RegExp(rules.map(([, source]) => `(?:${source})`).join('|'), 'g');
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    let group = 1;
    const [mark] = rules.find(([name]) => {
      const found = match[group] !== undefined;
      if (!found) group += name === 'link' ? 2 : 1;
      return found;
    }) as [Mark, string];
    const inner = match[group];
    out.push(text.slice(last, match.index));
    if (mark === 'url') {
      out.push(inner);
    } else if (mark === 'code') {
      out.push(<code className="font-mono">{inner}</code>);
    } else if (mark === 'link') {
      out.push(
        <>
          <span className="underline">{formatChat(inner, dialect)}</span>
          {` (${match[group + 1]})`}
        </>,
      );
    } else {
      const Tag = mark;
      out.push(<Tag>{formatChat(inner, dialect)}</Tag>);
    }
    last = match.index + match[0].length;
  }
  if (out.length === 0) return text;
  out.push(text.slice(last));
  return out.map((node, index) => <Fragment key={index}>{node}</Fragment>);
}

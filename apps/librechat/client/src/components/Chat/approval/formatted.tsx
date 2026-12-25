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
/** Elements whose content is not text the recipient reads. */
const DROPPED: Readonly<Record<string, true>> = Object.fromEntries(
  'SCRIPT STYLE HEAD TEMPLATE NOSCRIPT IFRAME OBJECT EMBED SVG MATH AUDIO VIDEO CANVAS'
    .split(' ')
    .map((tag) => [tag, true]),
);
/** What a kept element may carry of its `style`: nothing that could hide a word or load an address. */
const STYLES = ['font-weight', 'font-style', 'text-decoration', 'text-align'];

export interface MailLink {
  text: string;
  href: string;
}

const FRAME_HEAD = [
  '<!doctype html><meta charset="utf-8">',
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
  '<meta name="color-scheme" content="light">',
  '<style>html{background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:8px;overflow-wrap:anywhere}',
  'blockquote{margin:0 0 0 8px;padding-left:8px;border-left:2px solid GrayText}td,th{vertical-align:top;padding:2px 4px}',
  '[data-link]{color:LinkText;text-decoration:underline}</style>',
].join('');

/** Null when the HTML cannot be read, so the caller shows its source. */
export function mailDocument(
  html: string,
  imageLabel: string,
  reveal: (text: string) => string,
): { srcDoc: string; links: MailLink[] } | null {
  try {
    const source = new DOMParser().parseFromString(html, 'text/html');
    const target = document.implementation.createHTMLDocument('');
    const links: MailLink[] = [];
    const copy = (from: Node, into: Node): void => {
      if (from.nodeType === 3) {
        into.appendChild(target.createTextNode(reveal(from.nodeValue ?? '')));
        return;
      }
      if (from.nodeType === 8) {
        /* Outlook conditional comments are markup some clients render: write them out. */
        const data = from.nodeValue ?? '';
        if (/^\s*\[if\b/i.test(data)) {
          into.appendChild(target.createTextNode(reveal(`<!--${data}-->`)));
        }
        return;
      }
      if (from.nodeType !== 1) return;
      const element = from as Element;
      const tag = element.tagName.toUpperCase();
      if (DROPPED[tag] === true) return;
      if (tag === 'IMG') {
        const named = [element.getAttribute('alt'), element.getAttribute('src')]
          .map((value) => value?.trim())
          .filter(Boolean)
          .join(' ');
        into.appendChild(target.createTextNode(reveal(`[${imageLabel} ${named}]`)));
        return;
      }
      const href = tag === 'A' || tag === 'AREA' ? element.getAttribute('href')?.trim() : undefined;
      let parent = into;
      if (href) {
        parent = into.appendChild(target.createElement('span'));
        (parent as Element).setAttribute('data-link', '');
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
        parent = into.appendChild(kept);
      }
      element.childNodes.forEach((child) => copy(child, parent));
      if (href) {
        const text = parent.textContent?.trim() ?? '';
        if (text === '') parent.appendChild(target.createTextNode(reveal(href)));
        else if (text !== href) links.push({ text, href: reveal(href) });
      }
    };
    source.body.childNodes.forEach((child) => copy(child, target.body));
    return { srcDoc: `${FRAME_HEAD}${target.body.innerHTML}`, links };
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
        if (content) setHeight(content.documentElement.scrollHeight);
      }}
    />
  );
}

export type ChatDialect = 'whatsapp' | 'slack' | 'telegram-md';

/** A marker counts where it does not sit inside a word, as the chat apps read it. */
const marked = (marker: string): string => {
  /** The character itself, without the escape, for the two classes. */
  const char = marker.slice(-1);
  return `(?<![\\w${char}])${marker}(?=\\S)([\\s\\S]*?\\S)${marker}(?![\\w${char}])`;
};

type Mark = 'code' | 'strong' | 'em' | 's' | 'link';

const CODE: Array<[Mark, string]> = [
  ['code', '```([\\s\\S]+?)```'],
  ['code', '`([^`\\n]+)`'],
];
const MARKDOWN_LINK: [Mark, string] = ['link', '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)'];

const DIALECTS: Readonly<Record<ChatDialect, Array<[Mark, string]>>> = {
  whatsapp: [...CODE, ['strong', marked('\\*')], ['em', marked('_')], ['s', marked('~')]],
  slack: [
    ...CODE,
    MARKDOWN_LINK,
    ['strong', marked('\\*\\*')],
    ['strong', marked('__')],
    ['s', marked('~~')],
    ['em', marked('\\*')],
    ['em', marked('_')],
  ],
  'telegram-md': [
    ...CODE,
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
    if (mark === 'code') {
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

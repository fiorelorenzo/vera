import { announce, IconButton, useWords, words } from "@vera/ui";
import { marked, type Token, type Tokens } from "marked";
import { createContext, type MouseEvent, memo, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import look from "./Markdown.module.css";

/* The text of an agent is written by a program that read pages, mails and files of anybody, so it is never made into
   HTML: it is read into pieces, and each piece is drawn by us. What looks like a tag is shown as written. An image is
   never loaded, and a link goes nowhere by itself: the person is shown the address first. */

const SHOWN_MS = 2000;

const all = words({
	it: {
		copy: "Copia",
		copied: "Copiato",
		code: "Codice",
		table: "Tabella",
		done: "Fatto",
		todo: "Da fare",
		image: "Immagine",
		copyFailed: "Non è stato possibile copiare",
		tooMuch: "Questo messaggio è troppo complesso da formattare: è mostrato come testo.",
	},
	en: {
		copy: "Copy",
		copied: "Copied",
		code: "Code",
		table: "Table",
		done: "Done",
		todo: "To do",
		image: "Image",
		copyFailed: "It could not be copied",
		tooMuch: "This message is too complex to format: it is shown as text.",
	},
});

/** What happens when the person chooses a link: the screen shows the address before it is opened. */
export const LinkContext = createContext<(address: string) => void>(() => {});

/** The address as it will be opened, or nothing: only the web and mail. A name in another alphabet shows as it is. */
export function safeAddress(href: string): string | undefined {
	try {
		const url = new URL(href);
		// A name or a password before the host makes the address read as another one.
		if (url.username || url.password) return undefined;
		return ["https:", "http:", "mailto:"].includes(url.protocol) ? url.href : undefined;
	} catch {
		return undefined;
	}
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
/** The lexer leaves character references as written: they are read here, and only into text. */
const decode = (text: string) =>
	text.includes("&")
		? text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (all, name: string) => {
				if (name[0] !== "#") return NAMED[name.toLowerCase()] ?? all;
				const code = Number.parseInt(
					name.slice(name[1] === "x" || name[1] === "X" ? 2 : 1),
					name[1] === "x" || name[1] === "X" ? 16 : 10,
				);
				return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
			})
		: text;

/* A short text can ask for millions of elements, and the lexer slows with the square of some marks. What would draw
   more than this, or cost more than that to read, is shown as written. */
const MOST_NODES = 20_000;
const LONGEST_DRAWN = 100_000;
const MOST_DEPTH = 100;
/** Each item of a list is a few elements, and the lexer takes seconds over many thousands before they are counted. */
const MOST_ITEMS = 5000;
const MOST_MARKS = 20_000;
/* Marks are paired within one piece of running text, and a word is looked through from each of its letters: both cost
   their square. A word of four thousand letters is as far as the second goes. */
const MOST_PAIRING = 4_000_000;
const MOST_WORDS = 16_000_000;
/* A link is read at once, so a few signed ones do not make a message too much. One longer than a word may be is still
   too much, as what is drawn of it is. */
const LINK = /\bhttps?:\/\/[^\s<>]{1,4000}/g;

/**
 * Seen before the lexer, which would already have built it all: how deep lists and quotes go, and how many cells the
 * rows of a table would be padded to. It does not try to tell Markdown apart: every line counts, in a block of code too,
 * since a wrong guess would skip what the lexer reads. Each look at a line is linear in its length.
 */
function tooMuchToHold(text: string): boolean {
	if (text.length > LONGEST_DRAWN) return true;
	let columns = 0;
	let cells = 0;
	let items = 0;
	for (const line of text.split(/\r\n|\r|\n/)) {
		const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
		const markers = /^(?:[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t]))*/.exec(line)?.[0] ?? "";
		if (indent / 2 + (markers.match(/>|[-*+](?=[ \t])|[.)]/g)?.length ?? 0) > MOST_DEPTH) return true;
		if (/[-*+.)][ \t]$/.test(markers) && ++items > MOST_ITEMS) return true;
		// What could be the line under the head of a table, which says how many columns every row below gets.
		if (/^[\s>|:*+\-\d.)]*$/.test(line) && line.includes("-") && line.includes("|"))
			columns = Math.max(columns, line.split("|").length);
		else if (/^[ \t]*$/.test(line)) columns = 0;
		cells += columns;
		if (cells > MOST_NODES) return true;
	}
	return false;
}

/** Whether reading the running text would take too long, asked of the lexer's own blocks. */
function tooMuchToPair(text: string): boolean {
	let marks = 0;
	let pairing = 0;
	let words = 0;
	const look = (running: string) => {
		const found = running.match(/[*_~[\]<`!]/g)?.length ?? 0;
		marks += found;
		pairing += found * found;
		for (const word of running.replace(LINK, " ").match(/\S{100,}/g) ?? []) words += word.length * word.length;
	};
	const over = () => marks > MOST_MARKS || pairing > MOST_PAIRING || words > MOST_WORDS;
	const walk = (tokens: readonly Token[]) => {
		for (const token of tokens) {
			if (over()) return;
			// Code and tags are taken as they are.
			if (token.type === "code" || token.type === "html") continue;
			if (token.type === "list") walk((token as Tokens.List).items);
			else if (token.type === "table") {
				const table = token as Tokens.Table;
				for (const row of [table.header, ...table.rows]) for (const cell of row) look(cell.text);
			} else {
				const { tokens: inner, text: running } = token as Tokens.Generic;
				// The blocks are read and the running text in them is not yet: it has no pieces of its own.
				if (inner?.length) walk(inner);
				else if (typeof running === "string") look(running);
			}
		}
	};
	walk(new marked.Lexer().blockTokens(text.replace(/\r\n|\r/g, "\n")));
	return over();
}

/** How many elements the pieces would make, counted until it is too many. */
function count(tokens: readonly Token[], most: number): number {
	let nodes = 0;
	for (const token of tokens) {
		if (nodes > most) break;
		nodes++;
		const inner =
			token.type === "list"
				? (token as Tokens.List).items
				: token.type === "table"
					? [...(token as Tokens.Table).header, ...(token as Tokens.Table).rows.flat()]
					: ((token as Tokens.Generic).tokens ?? []);
		nodes += count(inner as Token[], most - nodes);
	}
	return nodes;
}

/** The pieces of a text, or nothing when it is to be shown as written: it never takes the screen down. */
export function read(text: string): ReturnType<typeof marked.lexer> | undefined {
	if (tooMuchToHold(text)) return undefined;
	try {
		if (tooMuchToPair(text)) return undefined;
		const tokens = marked.lexer(text);
		return count(tokens, MOST_NODES) > MOST_NODES ? undefined : tokens;
	} catch {
		// Nested too deep for the lexer.
		return undefined;
	}
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
	const tokens = useMemo(() => read(text), [text]);
	if (!tokens) return <Written text={text} />;
	// A link may be written before the address it points to, which comes further down.
	const links = JSON.stringify(tokens.links);
	return (
		<div className={look.markdown}>
			{tokens.map((token, at) => (
				// Blocks only come at the end while a text grows, so their place names them.
				// biome-ignore lint/suspicious/noArrayIndexKey: see above
				<Block key={at} token={token} links={links} />
			))}
		</div>
	);
});

function Copy({ text }: { text: string }) {
	const say = useWords(all);
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), SHOWN_MS);
		return () => window.clearTimeout(timer);
	}, [copied]);
	const copy = () =>
		navigator.clipboard.writeText(text).then(
			() => {
				setCopied(true);
				announce(say.copied);
			},
			() => announce(say.copyFailed),
		);
	return <IconButton icon={copied ? "check" : "copy"} label={copied ? say.copied : say.copy} onClick={copy} />;
}

/** A text too much to format: as it was written, with a way to take it elsewhere. */
/** A screen reader's view of one box of text costs the square of its lines: twenty thousand of them take seconds. */
const PART = 200;

/** A text of many lines in blocks of a few hundred each, which look and are copied the same as one. */
export function inParts(text: string): ReactNode {
	const parts: string[] = [];
	let from = 0;
	let lines = 0;
	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
		// The end of a block stands for the line break. Not next to an empty line, which it would swallow.
		if (++lines < PART || text[at - 1] === "\n") continue;
		parts.push(text.slice(from, at));
		from = at + 1;
		lines = 0;
	}
	if (parts.length === 0) return text;
	parts.push(text.slice(from));
	return parts.map((part, at) => (
		// The text only grows at the end, so the place of a block names it.
		// biome-ignore lint/suspicious/noArrayIndexKey: see above
		<span key={at} className={look.part}>
			{part}
		</span>
	));
}

function Written({ text }: { text: string }) {
	const say = useWords(all);
	return (
		<div className={look.written}>
			<p>{say.tooMuch}</p>
			<Copy text={text} />
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to be reached */}
			<pre tabIndex={0}>{inParts(text)}</pre>
		</div>
	);
}

/** A block that reads the same is not drawn again, so that a long answer grows without being redone. */
const Block = memo(
	function Block({ token }: { token: Token; links: string }) {
		return block(token, 0);
	},
	(a, b) => a.token.raw === b.token.raw && (a.links === b.links || !a.token.raw.includes("[")),
);

const blocks = (tokens: readonly Token[]) =>
	tokens.map((token, at) => (
		// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text keep their place
		<Piece key={at} token={token} />
	));
const Piece = ({ token }: { token: Token }) => block(token, 1);

function block(token: Token, inside: number): ReactNode {
	switch (token.type) {
		case "space":
		case "def":
			return null;
		case "paragraph":
			return <p>{inline((token as Tokens.Paragraph).tokens)}</p>;
		case "heading": {
			const { depth, tokens } = token as Tokens.Heading;
			// All one level, under the name of the conversation, whatever the writer chose: the size keeps their choice.
			return (
				<h2 className={look.heading} data-depth={Math.min(depth, 3)}>
					{inline(tokens)}
				</h2>
			);
		}
		case "code": {
			const { text, lang } = token as Tokens.Code;
			return <CodeBlock text={text} language={lang?.split(/\s/, 1)[0]} />;
		}
		case "blockquote":
			return <blockquote>{blocks((token as Tokens.Blockquote).tokens)}</blockquote>;
		case "list": {
			const list = token as Tokens.List;
			const items = list.items.map((item, at) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the items of one list keep their place
				<li key={at} data-task={item.task || undefined}>
					{item.task && <Task done={!!item.checked} />}
					{blocks(item.tokens)}
				</li>
			));
			return list.ordered ? <ol start={list.start === "" ? 1 : list.start}>{items}</ol> : <ul>{items}</ul>;
		}
		case "table":
			return <Table table={token as Tokens.Table} />;
		case "hr":
			return <hr />;
		// The text of a list item that has no paragraph of its own.
		case "text": {
			const { tokens, text } = token as Tokens.Text;
			const content = tokens ? inline(tokens) : decode(text);
			return inside ? <span>{content}</span> : <p>{content}</p>;
		}
		case "checkbox":
			return null;
		case "html":
			return <p className={look.raw}>{token.raw.trimEnd()}</p>;
		default:
			return <p>{token.raw}</p>;
	}
}

function inline(tokens: readonly Token[]): ReactNode {
	return tokens.map((token, at) => {
		switch (token.type) {
			case "text": {
				const text = token as Tokens.Text;
				return text.tokens ? inline(text.tokens) : decode(text.text);
			}
			case "escape":
				return (token as Tokens.Escape).text;
			case "strong":
				// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line keep their place
				return <strong key={at}>{inline((token as Tokens.Strong).tokens)}</strong>;
			case "em":
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				return <em key={at}>{inline((token as Tokens.Em).tokens)}</em>;
			case "del":
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				return <del key={at}>{inline((token as Tokens.Del).tokens)}</del>;
			case "codespan":
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				return <code key={at}>{(token as Tokens.Codespan).text}</code>;
			case "br":
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				return <br key={at} />;
			case "link": {
				const link = token as Tokens.Link;
				const href = safeAddress(link.autolink ? link.href : decode(link.href));
				const label = link.autolink ? link.text : inline(link.tokens);
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: as above
					<Link key={at} href={href}>
						{label}
					</Link>
				);
			}
			case "image": {
				const image = token as Tokens.Image;
				const href = safeAddress(decode(image.href));
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				return <Picture key={at} name={decode(image.text)} href={href} />;
			}
			case "checkbox":
				return null;
			default:
				return token.raw;
		}
	});
}

/** An address that cannot be opened is left as its words. */
function Link({ href, children }: { href: string | undefined; children: ReactNode }) {
	const choose = useContext(LinkContext);
	const stop = (event: MouseEvent) => event.preventDefault();
	if (!href) return <span>{children}</span>;
	return (
		<a
			href={href}
			draggable={false}
			onClick={(event) => {
				event.preventDefault();
				choose(href);
			}}
			// A middle click and the menu of the system would open it without showing it.
			onAuxClick={stop}
			onContextMenu={stop}
		>
			{children}
		</a>
	);
}

/** An image is never fetched: it would tell its server that the person read this, and when. */
function Picture({ name, href }: { name: string; href: string | undefined }) {
	const say = useWords(all);
	return <Link href={href}>{name ? `${say.image}: ${name}` : say.image}</Link>;
}

function Task({ done }: { done: boolean }) {
	const say = useWords(all);
	return (
		<span className={look.task} data-done={done || undefined} role="img" aria-label={done ? say.done : say.todo} />
	);
}

function CodeBlock({ text, language }: { text: string; language: string | undefined }) {
	const say = useWords(all);
	return (
		<figure className={look.code}>
			<figcaption>
				<span>{language || say.code}</span>
				<Copy text={text} />
			</figcaption>
			{/* Scrolls sideways alone, and the keys can scroll it. */}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to be reached */}
			<pre tabIndex={0}>
				<code>{inParts(text)}</code>
			</pre>
		</figure>
	);
}

function Table({ table }: { table: Tokens.Table }) {
	const say = useWords(all);
	const cell = (content: Tokens.TableCell, at: number, head: boolean) => {
		const Cell = head ? "th" : "td";
		return (
			<Cell key={at} data-align={content.align ?? undefined}>
				{inline(content.tokens)}
			</Cell>
		);
	};
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to be reached
		<section className={look.table} aria-label={say.table} tabIndex={0}>
			<table>
				<thead>
					<tr>{table.header.map((content, at) => cell(content, at, true))}</tr>
				</thead>
				<tbody>
					{table.rows.map((row, at) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the rows of one table keep their place
						<tr key={at}>{row.map((content, column) => cell(content, column, false))}</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}

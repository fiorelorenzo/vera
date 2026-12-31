import { announce, Button, useWords, words } from "@vera/ui";
import { marked, type Token, type Tokens } from "marked";
import { createContext, type MouseEvent, memo, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import look from "./Markdown.module.css";

/* The text of an agent is written by a program that read pages, mails and files of anybody, so it is never made into
   HTML: it is read into pieces, and each piece is drawn by us. What looks like a tag is shown as written. An image is
   never loaded, and a link goes nowhere by itself: the person is shown the address first. */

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
	},
});

/** What happens when the person chooses a link: the screen shows the address before it is opened. */
export const LinkContext = createContext<(address: string) => void>(() => {});

/** The address as it will be opened, or nothing: only the web and mail. A name in another alphabet shows as it is. */
export function safeAddress(href: string): string | undefined {
	try {
		const url = new URL(href);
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

/** A text built to be read too deep, or one the lexer fails on, is shown as written: it never takes the screen down. */
function read(text: string): Token[] {
	try {
		return marked.lexer(text);
	} catch {
		return [{ type: "html", raw: text, text, block: true, pre: false }];
	}
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
	const tokens = useMemo(() => read(text), [text]);
	return (
		<div className={look.markdown}>
			{tokens.map((token, at) => (
				// Blocks only come at the end while a text grows, so their place names them.
				// biome-ignore lint/suspicious/noArrayIndexKey: see above
				<Block key={at} token={token} />
			))}
		</div>
	);
});

/** A block that reads the same is not drawn again, so that a long answer grows without being redone. */
const Block = memo(
	function Block({ token }: { token: Token }) {
		return block(token, 0);
	},
	(a, b) => a.token.raw === b.token.raw,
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

const SHOWN_MS = 2000;

function CodeBlock({ text, language }: { text: string; language: string | undefined }) {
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
	return (
		<figure className={look.code}>
			<figcaption>
				<span>{language || say.code}</span>
				<Button kind="quiet" onClick={copy}>
					{copied ? say.copied : say.copy}
				</Button>
			</figcaption>
			{/* Scrolls sideways alone, and the keys can scroll it. */}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to be reached */}
			<pre tabIndex={0}>
				<code>{text}</code>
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

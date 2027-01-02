/// <reference types="node" />
/* Four promises of the interface, checked on every file of it:
   - no component writes a colour, a size or a duration of its own: they are tokens in `src/tokens.css`;
   - no component of the product writes a text outside `words`, where a language could lack it;
   - no component draws a wait of its own: a movement without end belongs to the waits and to the faces;
   - no component listens for an event of an animation: the app's root takes no such listener, as with one a web view
     wakes the page at every turn of every animation, and what waits for it would wait for ever.
   `node check.ts` fails and says where. */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Every colour CSS knows by name. */
const NAMES =
	"aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgr[ae]y|darkgreen|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategr[ae]y|darkturquoise|darkviolet|deeppink|deepskyblue|dimgr[ae]y|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gr[ae]y|green|greenyellow|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgr[ae]y|lightgreen|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategr[ae]y|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategr[ae]y|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen";
const COLOUR = /#[0-9a-f]{3,8}\b|(?<![\w-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const NAMED = new RegExp(`(?<![\\w-])(${NAMES})(?![\\w-])`, "i");
const UNITS = "px|rem|em|pt|pc|q|ch|ex|lh|rlh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|in|s|ms";
/** A number with a unit of length or of time, unless it is zero or the whole of the screen or of the container. */
const SIZE = new RegExp(`(?<![\\w.-])-?(?!0(?![.\\d])|100(?:dvh|dvw|vw|vh|cqw|cqh)\\b)\\d*\\.?\\d+(${UNITS})\\b`);
/** The properties of a style whose number is a share or an order, not a size. */
const PLAIN = new Set(["opacity", "zIndex", "flex", "flexGrow", "flexShrink", "order", "fontWeight", "aspectRatio"]);

const IN_CODE: readonly [RegExp, string][] = [
	// A link to a part of the page looks like a colour.
	[/(?<!\b(?:href|to)=\{?)["'`]#[0-9a-f]{3,8}["'`]|\b(rgba?|hsla?)\(/i, "a colour of its own"],
	[/\b(fill|stroke|color|stopColor)="(?!none\b|currentColor\b|url\()/, "a colour of its own"],
	[
		new RegExp(
			`\\b(color|background(Color)?|borderColor|outlineColor|fill|stroke)\\s*:\\s*["'\`](${NAMES})["'\`]`,
			"i",
		),
		"a colour of its own",
	],
	[/["'`](?:[^"'`\n]*[\s(:,])?-?\d*\.?\d+(px|rem|em|pt)\b/, "a size of its own"],
	[/<svg\b[^>]*\s(width|height)=/, "a size of its own"],
	// Ask the animation instead: `getAnimations()` and what each has `finished`.
	[/\bonAnimation(Start|Iteration|End)\w*|["'`](webkit)?animation(start|iteration|end)["'`]/i, "an animation's event"],
];
const TEXT: readonly [RegExp, string][] = [
	[
		/\b(aria-label|aria-description|aria-valuetext|placeholder|title|alt|label)="[^"]*\p{L}[^"]*"/u,
		"a text outside words",
	],
	// What a component is handed in a list, like the items of a menu.
	[/\b(label|detail|title|placeholder)\s*:\s*(["'`])(?:(?!\2).)*\p{L}(?:(?!\2).)*\2/u, "a text outside words"],
];

/** A string, or a comment. A quote that does not close on its line, as an apostrophe in a text, is neither. */
const TOKENS = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|(?<![:\\])\/\/.*$/gm;
/** Comments are blanked, not cut, so that a fault keeps its line number. A string is left whole, whatever it holds. */
const withoutComments = (source: string) =>
	source.replace(TOKENS, (found, string) => (string ? found : found.replace(/[^\n]/g, " ")));
/** Where something may move without end: the one drawing of every wait, and an agent's face. */
const ENDLESS = new Set(["packages/ui/src/Waiting.module.css", "packages/ui/src/Face.module.css"]);

const lineAt = (source: string, at: number) => source.slice(0, at).split("\n").length;

/** Where the bracket that opens at `from` closes, strings aside. */
function closing(code: string, from: number): number {
	let depth = 0;
	for (const found of code
		.slice(from)
		.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|[({[\]})]/g)) {
		if ("([{".includes(found[0])) depth++;
		else if (")]}".includes(found[0]) && --depth === 0) return from + found.index;
	}
	return code.length;
}

/** The catalogues are where texts belong: they are blanked before looking for texts elsewhere. */
function withoutWords(code: string): string {
	let rest = code;
	for (const call of code.matchAll(/\bwords(<[^()]*>)?\(/g)) {
		const from = call.index + call[0].length - 1;
		const to = closing(code, from);
		rest = rest.slice(0, from) + rest.slice(from, to).replace(/[^\n]/g, " ") + rest.slice(to);
	}
	return rest;
}

/** What is wrong in one file, one line each. `defined` are the names that `var()` can read. */
export function faults(path: string, source: string, defined: ReadonlySet<string>): string[] {
	const code = withoutComments(source);
	const found: string[] = [];
	const report = (at: number, what: string) => found.push(`${path}:${lineAt(code, at)} ${what}`);
	const search = (where: string, rules: readonly [RegExp, string][]) => {
		for (const [rule, what] of rules)
			for (const match of where.matchAll(new RegExp(rule, `g${rule.flags}`))) report(match.index, what);
	};
	if (path.endsWith(".css")) {
		for (const declaration of code.matchAll(/[\w-]+\s*:\s*[^;{}]+(?=[;}])/g)) {
			const value = declaration[0].slice(declaration[0].indexOf(":") + 1);
			if (COLOUR.test(value) || NAMED.test(value)) report(declaration.index, "a colour of its own");
			if (SIZE.test(value)) report(declaration.index, "a size of its own");
			if (declaration[0].startsWith("animation") && /\binfinite\b/.test(value) && !ENDLESS.has(path))
				report(declaration.index, "a wait of its own");
		}
	} else {
		search(code, IN_CODE);
		// A number in a style is pixels.
		for (const style of code.matchAll(/style=\{/g)) {
			const from = style.index + style[0].length - 1;
			const inside = code.slice(from, closing(code, from));
			for (const [property, name, value] of inside.matchAll(/["']?(\w+)["']?\s*:\s*(-?\d*\.?\d+)/g))
				if (!PLAIN.has(name as string) && Number(value) !== 0)
					report(from + inside.indexOf(property), "a size of its own");
		}
		// The words of the gallery's headings are the names of the components, for whoever builds with them.
		if (!path.startsWith("apps/gallery/")) search(withoutWords(code), TEXT);
	}
	for (const use of code.matchAll(/var\(\s*(--[\w-]+)/g))
		if (!defined.has(use[1] as string)) report(use.index, `no token is called ${use[1]}`);
	return found;
}

/** Every fault of the interface under a repository: the `src` of each package and app. */
export function check(root: string): string[] {
	const files: [string, string][] = [];
	for (const base of ["packages", "apps"])
		for (const name of readdirSync(join(root, base))) {
			const src = join(root, base, name, "src");
			let entries: string[];
			try {
				entries = readdirSync(src, { recursive: true, encoding: "utf8" });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!/\.(css|tsx?)$/.test(entry) || /\.(test\.tsx?|d\.ts)$/.test(entry)) continue;
				const path = join(src, entry);
				files.push([relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]);
			}
		}
	const defined = new Set<string>();
	for (const [, source] of files)
		for (const name of source.matchAll(/(--[\w-]+)["']?\s*:/g)) defined.add(name[1] as string);
	return files
		.filter(([path]) => path !== "packages/ui/src/tokens.css")
		.flatMap(([path, source]) => faults(path, source, defined));
}

if (process.argv[1] === import.meta.filename) {
	const found = check(join(import.meta.dirname, "..", ".."));
	if (found.length) {
		process.stderr.write(`${found.join("\n")}\n`);
		process.exit(1);
	}
}

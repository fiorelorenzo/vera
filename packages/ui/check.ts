/// <reference types="node" />
/* Two promises of the interface, checked on every file of it:
   - no component writes a colour, a size or a duration of its own: they are tokens in `src/tokens.css`;
   - no component of the product writes a text outside `words`, where a language could lack it.
   `node check.ts` fails and says where. */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const COLOUR = /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i;
const NAMED = /(?<![\w-])(white|black|red|green|blue|yellow|orange|gr[ae]y|silver|purple|pink)(?![\w-])/i;
/** A number with a unit of length or of time, unless it is zero or the whole of the screen or of the container. */
const SIZE =
	/(?<![\w.-])-?(?!0(?![.\d])|100(?:dvh|dvw|vw|vh|cqw|cqh)\b)\d*\.?\d+(px|rem|em|pt|ch|ex|vw|vh|vmin|vmax|dvw|dvh|cqw|cqh|cqi|cm|mm|in|s|ms)\b/;

const IN_CODE: readonly [RegExp, string][] = [
	[/["'`]#[0-9a-f]{3,8}["'`]|\b(rgba?|hsla?)\(/i, "a colour of its own"],
	[/\b(fill|stroke|color|stopColor)="(?!none\b|currentColor\b|url\()/, "a colour of its own"],
	[/["'`](?:[^"'`\n]*[\s(:,])?-?\d*\.?\d+(px|rem|em|pt)\b/, "a size of its own"],
	[
		/style=\{\{[^}]*\b(width|height|margin\w*|padding\w*|gap|top|left|right|bottom|fontSize|borderRadius)\s*:\s*-?\d/,
		"a size of its own",
	],
	[/<svg\b[^>]*\s(width|height)=/, "a size of its own"],
];
const TEXT: readonly [RegExp, string][] = [
	[
		/\b(aria-label|aria-description|aria-valuetext|placeholder|title|alt|label)="[^"]*\p{L}[^"]*"/u,
		"a text outside words",
	],
];

/** Comments are blanked, not cut, so that a fault keeps its line number. */
const withoutComments = (source: string) =>
	source.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\\])\/\/.*$/gm, (comment) => comment.replace(/[^\n]/g, " "));
const lineAt = (source: string, at: number) => source.slice(0, at).split("\n").length;

/** What is wrong in one file, one line each. `defined` are the names that `var()` can read. */
export function faults(path: string, source: string, defined: ReadonlySet<string>): string[] {
	const code = withoutComments(source);
	const found: string[] = [];
	const report = (at: number, what: string) => found.push(`${path}:${lineAt(code, at)} ${what}`);
	if (path.endsWith(".css")) {
		for (const declaration of code.matchAll(/[\w-]+\s*:\s*[^;{}]+(?=[;}])/g)) {
			const value = declaration[0].slice(declaration[0].indexOf(":") + 1);
			if (COLOUR.test(value) || NAMED.test(value)) report(declaration.index, "a colour of its own");
			if (SIZE.test(value)) report(declaration.index, "a size of its own");
		}
	} else {
		// The words of the gallery's headings are the names of the components, for whoever builds with them.
		const rules = path.startsWith("apps/gallery/") ? IN_CODE : [...IN_CODE, ...TEXT];
		for (const [rule, what] of rules)
			for (const match of code.matchAll(new RegExp(rule, `g${rule.flags}`))) report(match.index, what);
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

/**
 * What no tool of a session or of its helpers may reach: the data folder of the product, which holds the sign-ins, the
 * settings and everybody's conversations. The conversation's own session folder in it can be read. This is the first
 * wall, on what a tool is asked for. What a shell, a code tool or a program does is held by the wall the runner puts
 * around the whole process.
 *
 * The rule does not guess how omp reads a value: only one that can be read in a single way is let through, a plain
 * path or glob, or an address that starts with a known "scheme://". Everything else is refused, to be written plainly,
 * and so is an argument or a tool that `arguments.json` does not name.
 */
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { extractUriScheme } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { globSearchPath } from "@oh-my-pi/pi-coding-agent/tools/details/glob";
import { expandPath, parseSearchPath, resolveReadPath, resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { nextPathSeparator } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { editInspect } from "@oh-my-pi/pi-natives";
import { splitPathAndSel } from "@oh-my-pi/pi-utils";
import table from "./arguments.json";

export type Private = { data: string; saved: string; copy?: string | null };

/** What the arguments of each tool hold, or "any" for one that takes no path whatever it is given. */
const ARGUMENTS: Record<string, { paths?: string[]; other?: string[]; any?: boolean }> = table;
/** Tools that only look. */
const READING = ["read", "grep", "glob", "ast_grep", "find"];
/** Tools that go into the folders under the path they are given. */
const SEARCHING = ["grep", "glob", "ast_grep", "ast_edit", "find"];
/** Tools that may take several paths written in one string. */
const LISTING = ["read", "grep", "glob", "ast_grep", "ast_edit"];
/** Addresses omp itself asks the person for, or that lead to no file. */
const ASKED = ["http", "https", "ssh", "agent", "proc", "issue", "pr", "mr", "conflict"];
/** The ones of them that are reached through the network. */
const NETWORK = ["http", "https", "ssh", "issue", "pr", "mr"];
/** What omp takes for a page of the web without a scheme: "www.host", or "host:port/". */
const BARE = /^(www\.|(\d{1,3}\.){3}\d{1,3}(:\d+)?\/|[a-z0-9.-]+:\d+\/)/i;
/** Addresses that only give something of this session or of omp itself. */
const LOOKED = ["local", "history", "artifact", "omp", "help", "attachment", "cfg", "git"];
const SEPARATOR = process.platform === "win32" ? /[\\/]/ : "/";

const KEPT = "This is in, or reaches into, the data Vera keeps for itself and for people. No tool may use it.";
const plainly = (why: string) =>
	`This path can be read in more than one way: ${why}. Write the path plainly: an absolute or "./" path, or an address that starts with its "scheme://".`;

/**
 * Whether a value is an address, and of which scheme, as it is written. omp reads a scheme without regard to its
 * case, so one with a capital can be read two ways and is refused by the rule: whoever compares the answer with a
 * scheme does so after it.
 */
export function addressOf(value: string): string | undefined {
	return /^([a-z][a-z0-9+.-]+):\/\//i.exec(value)?.[1];
}

/** What the rule took the paths of a call to be, kept to compare with where omp says it wrote. */
export type Understood = {
	at: Set<string>;
	written: string[];
	addressed: boolean;
	/** What the call reaches outside the folder of the job: paths, and addresses of the network. */
	outside: Set<string>;
};
export const understanding = (): Understood => ({ at: new Set(), written: [], addressed: false, outside: new Set() });

/**
 * The first path omp says a call wrote that is not one the rule had understood, or that is in the data. One under the
 * folder of the job that ends in what was written is omp finding a file the call named in part.
 */
export function elsewhere(details: unknown, cwd: string, kept: Private, understood: Understood): string | undefined {
	type File = { path?: unknown; sourcePath?: unknown; move?: unknown; resolvedPath?: unknown };
	const result = (details ?? {}) as File & { perFileResults?: File[] };
	const data = identity(kept.data);
	const copy = kept.copy ? identity(kept.copy) : undefined;
	for (const file of [result, ...(result.perFileResults ?? [])]) {
		for (const named of [file.resolvedPath, file.path, file.sourcePath, file.move]) {
			if (typeof named !== "string" || addressOf(named)) continue;
			const at = follow(resolve(cwd, named));
			for (let above = at; ; above = dirname(above)) {
				if (copy !== undefined && identity(above) === copy) break;
				if (identity(above) === data) return named;
				if (dirname(above) === above) break;
			}
			// What an address leads to is omp's to say.
			if (understood.addressed || understood.at.has(at)) continue;
			const found = identity(at);
			if (found !== undefined && [...understood.at].some(spot => identity(spot) === found)) continue;
			const inside = at.startsWith(`${follow(cwd)}/`);
			if (inside && understood.written.some(written => at.endsWith(`/${written.replace(/^(\.\/)+/, "")}`))) continue;
			return named;
		}
	}
	return undefined;
}

/** Why the call is refused, or nothing when it may run. */
export async function refused(
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
	kept: Private,
	understood: Understood,
): Promise<string | undefined> {
	const rule = Object.hasOwn(ARGUMENTS, tool) ? ARGUMENTS[tool] : undefined;
	if (!rule) return `Vera has no rule for the tool ${tool}, so it is not run.`;
	if (rule.any) return undefined;
	const paths = rule.paths ?? [];
	const unknown = Object.keys(input).filter(n => n !== "i" && !paths.includes(n) && !rule.other?.includes(n));
	if (unknown.length) return `Vera does not know the argument ${unknown.join(", ")} of ${tool}: leave it out.`;

	const given: string[] = [];
	for (const name of paths) {
		const value = input[name];
		if (value === undefined || value === null) continue;
		for (const one of Array.isArray(value) ? value : [value]) {
			if (typeof one !== "string") return plainly(`"${name}" is not a string or a list of strings`);
			given.push(one);
		}
	}
	if (tool === "edit") {
		for (const path of edited(input)) given.push(path);
		if (!given.length) return "Which files this edits cannot be told, so it is not run.";
	}
	// omp puts the two together before it looks.
	if (tool === "glob" && typeof input.pattern === "string") given.push(globSearchPath(input) ?? "");
	if (SEARCHING.includes(tool) && !given.length) given.push(".");

	const data = identity(kept.data);
	const saved = identity(kept.saved);
	const copy = kept.copy ? identity(kept.copy) : undefined;
	/** Whether the path is in the data folder, and not in what the session may look at. */
	const within = (path: string) => {
		for (let at = path; ; at = dirname(at)) {
			const found = identity(at);
			if (found !== undefined) {
				if (found === saved) return !READING.includes(tool);
				if (found === copy) return false;
				if (found === data) return true;
			}
			if (dirname(at) === at) return false;
		}
	};
	/** Whether the data folder is under the path. */
	const holds = (path: string) => {
		const found = identity(path);
		if (found === undefined) return false;
		for (let at = dirname(follow(kept.data)); ; at = dirname(at)) {
			if (identity(at) === found) return true;
			if (dirname(at) === at) return false;
		}
	};
	const reading = READING.includes(tool);
	const searching = SEARCHING.includes(tool);
	/** The folder of the job, what the session may look at, and its temporary folder. */
	const own = [cwd, kept.saved, process.env.TMPDIR].flatMap(folder => (folder ? (identity(folder) ?? []) : []));
	const outside = (path: string) => {
		for (let at = path; ; at = dirname(at)) {
			const found = identity(at);
			if (found !== undefined && own.includes(found)) return false;
			if (dirname(at) === at) return true;
		}
	};

	/** Why this one path or address is refused. */
	const one = async (value: string): Promise<string | undefined> => {
		if (!value) return undefined;
		const why = twoWays(value);
		if (why) return plainly(why);
		const address = addressOf(value);
		if (address && address !== "file") {
			understood.addressed = true;
			if (NETWORK.includes(address)) understood.outside.add(value);
			if (ASKED.includes(address) || (LOOKED.includes(address) && reading)) return undefined;
			return `${address}:// cannot be used here.`;
		}
		if (reading && BARE.test(value) && identity(resolve(cwd, value)) === undefined) understood.outside.add(value);
		const read = expandPath(value);
		const names = new Set([value, read, splitPathAndSel(read).path]);
		// A member of an archive or a database, or a question about a file, follows its name.
		for (let at = 1; at < read.length; at++) if (read[at] === ":" || read[at] === "?") names.add(read.slice(0, at));
		for (const name of names) {
			// A bare "/" is the folder of the job for omp.
			const path = /^\/+$/.test(name) ? "." : name;
			const { basePath, glob } = parseSearchPath(path);
			if (glob !== undefined && (reading || searching) && climbs(glob))
				return plainly("the pattern itself could lead out of its folder");
			understood.written.push(path);
			for (const each of new Set([path, basePath])) {
				// As it is read: folded as text, link by link as the system would, and as omp looks for a file.
				const spots = [resolve(cwd, each), parse(each).root ? each : `${join(cwd, ".")}/${each}`];
				if (!/^[a-z][a-z0-9+.-]+:\//i.test(each))
					spots.push(reading ? await resolveReadPath(each, cwd) : resolveToCwd(each, cwd));
				for (const spot of spots) {
					const at = follow(spot);
					if (within(at) || ((searching || tool === "read") && each === basePath && holds(at))) return KEPT;
					understood.at.add(at);
					if (outside(at)) understood.outside.add(value);
				}
			}
		}
		return undefined;
	};

	for (const value of given) {
		const items = [value];
		// omp takes a string that names nothing for a list of paths.
		if (LISTING.includes(tool) && !(await exists(value, cwd))) items.push(...listed(value));
		for (const item of items) {
			const why = await one(item);
			if (why) return why;
		}
	}
	return undefined;
}

/** Why a value could be taken for something else than the path or the address it looks like. */
function twoWays(value: string): string | undefined {
	if (/[\p{Cc}\p{Cf}]/u.test(value)) return "it has a control or an invisible character";
	if (/[^\S ]/u.test(value)) return "it has a space that is not the plain one";
	if (value !== value.trim()) return "it starts or ends with a space";
	if (/^["'`@:]|["'`]$/.test(value)) return 'it starts with a quote, "@" or ":", or ends with a quote';
	if (process.platform !== "win32" && value.includes("\\")) return "it has a backslash";
	// omp takes a path glued before an address as the address alone.
	if (value.includes("://") && !addressOf(value)) return 'it has "://" after something else';
	// omp takes the brackets off the header of an edit, and reads a list written inside a string.
	if (value.startsWith("[") && value.endsWith("]")) return "it is wrapped in brackets";
	if (value.startsWith("***")) return 'it starts with "***", as the header of a patch does';
	const address = addressOf(value);
	if (address && address !== address.toLowerCase()) return "its scheme has a capital";
	if (!address && (/^[a-z][a-z0-9+.-]+:\//i.test(value) || extractUriScheme(value) !== undefined))
		return 'it starts with a word and ":" that is not followed by "//"';
	return undefined;
}

/** Whether the pattern part of a glob can leave the folder before it. */
function climbs(glob: string): boolean {
	let depth = 0;
	for (const char of glob) {
		if (char === "{") depth++;
		else if (char === "}") depth--;
		else if (char === "/" && depth > 0) return true;
	}
	return glob.includes("..");
}

/** Whether the value names a file or a folder as it stands. */
async function exists(value: string, cwd: string): Promise<boolean> {
	if (value.includes("://") || /^[a-z][a-z0-9+.-]+:\//i.test(value)) return false;
	return identity(await resolveReadPath(value, cwd)) !== undefined;
}

/** The parts of a list written in one string, split where omp may split it. */
function listed(value: string): string[] {
	if (nextPathSeparator(value, "mixed") < 0) return [];
	const parts: string[] = [];
	for (let from = 0; from <= value.length; ) {
		const next = nextPathSeparator(value, "mixed", from);
		const end = next < 0 ? value.length : next;
		const part = value.slice(from, end);
		if (part) parts.push(part);
		from = end + 1;
	}
	return parts;
}

/**
 * The files an edit writes. omp edits in the one way the session pins, where what inspects a call and what applies it
 * read it alike.
 */
function edited(input: Record<string, unknown>): string[] {
	const found = new Set<string>();
	try {
		const inspected = editInspect("sloppy", JSON.stringify(input));
		for (const path of inspected.paths) found.add(path);
		for (const op of inspected.fileOps) {
			found.add(op.path);
			if (op.to !== undefined && op.to !== null) found.add(op.to);
		}
	} catch {
		// Names nothing that can be told.
	}
	return [...found];
}

/** Where a path leads, link by link, also when its end does not exist yet. */
function follow(path: string): string {
	const { root } = parse(path);
	let at = root;
	const left = path.slice(root.length).split(SEPARATOR);
	let links = 0;
	while (left.length) {
		const part = left.shift() as string;
		if (!part || part === ".") continue;
		if (part === "..") {
			at = dirname(at);
			continue;
		}
		const next = join(at, part);
		let target: string | undefined;
		try {
			if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next);
		} catch {
			// Not there yet.
		}
		if (target === undefined) {
			at = next;
			continue;
		}
		if (++links > 40) throw new Error("too many links");
		const from = parse(target).root;
		if (from) at = from;
		left.unshift(...target.slice(from.length).split(SEPARATOR));
	}
	return at;
}

/** A file or folder whatever it is called: links, letter case and the other names of a disk included. */
function identity(path: string): string | undefined {
	try {
		const found = statSync(path, { bigint: true });
		return `${found.dev}:${found.ino}`;
	} catch {
		return undefined;
	}
}

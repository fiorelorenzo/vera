/**
 * What no tool of a session or of its helpers may reach: the data folder of the product, which holds the sign-ins, the
 * settings and everybody's conversations. The conversation's own session folder in it can be read. Commands of a shell
 * or of a code tool get round this, until they run contained.
 */
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { magicEditPaths } from "@oh-my-pi/pi-coding-agent/edit/magic";
import { expandPath } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { editInspect } from "@oh-my-pi/pi-natives";

export type Private = { data: string; saved: string };

/** Tools that only look. */
const READING = ["read", "grep", "glob", "ast_grep", "find"];
/** Tools that go into the folders under the path they are given. */
const SEARCHING = ["grep", "glob", "ast_grep", "ast_edit", "find"];
/** The names a tool we do not know may give a path or an address. */
const NAMED = /^(path|paths|file|files|cwd|dir|directory|url|uri|program|target)$/i;
/** Addresses omp itself asks the person for, or that lead to no file. */
const ASKED = ["http", "https", "ssh", "agent", "proc", "issue", "pr", "mr", "conflict"];
/** Addresses that only give something of this session or of omp itself. */
const LOOKED = ["local", "history", "artifact", "omp", "help", "attachment", "cfg", "git"];
const EDIT_MODES = ["apply_patch", "hashline", "patch", "replace", "sloppy"];
const SEPARATOR = process.platform === "win32" ? /[\\/]/ : "/";

/** Why the call is refused, or nothing when it may run. */
export function refused(tool: string, input: Record<string, unknown>, cwd: string, kept: Private): string | undefined {
	let given: string[];
	if (tool === "edit") {
		given = edited(input);
		if (!given.length) return "Which files this edits cannot be told, so it is not run.";
	} else if (tool === "read" || tool === "write") given = strings(input.path);
	else if (tool === "bash") given = strings(input.cwd);
	else if (tool === "ast_edit") given = strings(input.paths ?? ".");
	else if (SEARCHING.includes(tool)) given = strings(input.path ?? ".");
	else given = Object.entries(input).flatMap(([name, value]) => (NAMED.test(name) ? strings(value) : []));

	const data = identity(kept.data);
	const saved = identity(kept.saved);
	/** Whether the path is in the data folder, and not in what the session may look at. */
	const within = (path: string) => {
		for (let at = path; ; at = dirname(at)) {
			const found = identity(at);
			if (found !== undefined) {
				if (found === saved) return !READING.includes(tool);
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
	const whole = tool === "read" || SEARCHING.includes(tool);
	const reason = "This is in, or reaches into, the data Vera keeps for itself and for people. No tool may use it.";

	for (const written of given) {
		for (const piece of pieces(written)) {
			const address = /^[\s"']*([a-z][a-z0-9+.-]+):\//i.exec(piece)?.[1]?.toLowerCase();
			if (address) {
				if (ASKED.includes(address) || (LOOKED.includes(address) && READING.includes(tool))) continue;
				return `${address}:// cannot be used here.`;
			}
			for (const path of spelled(piece)) {
				const fixed = fixedPart(path);
				if (fixed === undefined) return "Where this pattern leads cannot be told, so it is not run.";
				for (const each of new Set([path, fixed])) {
					// As it is read: first folded as text, and link by link as the system would.
					const absolute = parse(each).root ? each : join(cwd, ".") + "/" + each;
					for (const at of [follow(resolve(cwd, each)), follow(absolute)]) {
						if (within(at) || (whole && each === fixed && holds(at))) return reason;
					}
				}
			}
		}
	}
	return undefined;
}

/** The files an edit writes, whatever the way of editing omp is set to. */
function edited(input: Record<string, unknown>): string[] {
	const found = new Set([...strings(input.path), ...strings(input.paths)]);
	const json = JSON.stringify(input);
	for (const mode of EDIT_MODES) {
		try {
			const inspected = editInspect(mode, json);
			for (const path of inspected.paths) found.add(path);
			for (const op of inspected.fileOps) {
				found.add(op.path);
				if (op.to !== undefined && op.to !== null) found.add(op.to);
			}
		} catch {
			// Not written in this way.
		}
	}
	if (typeof input.input === "string") for (const path of magicEditPaths(input.input)) found.add(path);
	return [...found];
}

function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(strings);
	return [];
}

/** The value, and each part of it, as omp may take a list written in one string. */
function pieces(value: string): Set<string> {
	return new Set(
		[value, ...value.split(";"), ...value.split(","), ...value.split(/[;,\s]+/)]
			.map(piece => piece.trim())
			.filter(Boolean),
	);
}

/** The paths a piece may stand for: without quotes, selectors or escapes, and with each choice of its braces. */
function spelled(piece: string): Set<string> {
	const found = new Set<string>();
	const unquoted = piece.replace(/^["']+|["']+$/g, "");
	for (const written of new Set([piece, unquoted, unquoted.replace(/\\([ \t"'(){}[\]])/g, "$1")])) {
		const path = expandPath(written);
		const cuts = [path.length];
		for (let at = 1; at < path.length; at++) if (":?#".includes(path[at] as string)) cuts.push(at);
		for (const cut of cuts) {
			for (const choice of braces(path.slice(0, cut))) {
				// A bare "/" is the folder of the job for omp.
				found.add(/^\/+$/.test(choice) && /^\/+$/.test(path) ? "." : choice);
			}
		}
	}
	return found;
}

function braces(path: string, depth = 0): string[] {
	const group = depth < 4 ? /\{([^{}]*,[^{}]*)\}/.exec(path) : null;
	if (!group) return [path];
	const before = path.slice(0, group.index);
	const after = path.slice(group.index + group[0].length);
	return (group[1] as string).split(",").flatMap(choice => braces(before + choice + after, depth + 1));
}

/** The part of a path before its first pattern. Undefined when the pattern itself could climb out. */
function fixedPart(path: string): string | undefined {
	const parts = path.split(SEPARATOR);
	const first = parts.findIndex(part => /[*?[{]/.test(part));
	if (first < 0) return path;
	if (parts.slice(first).some(part => part.includes(".."))) return undefined;
	return parts.slice(0, first).join("/") || (parse(path).root ? "/" : ".");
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

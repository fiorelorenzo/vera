// Installed by the vera client (`vera disconnect` removes it). Pre-execution guard for Gmail drafts and
// sends made through an MCP server.
//
// Why it exists: a draft created with body_format "plain" is a text/plain-only message, so Gmail opens it
// in plain-text mode and hard-wraps every line at about 70 columns when it is sent. Outlook and phone
// clients then show sentences broken mid-line. A draft created with body_format "html" comes out
// multipart/alternative with the Gmail signature as HTML.
//
// It also refuses a body that types the closing (a sign-off line and then a name), since the account's
// Gmail signature adds the closing again. include_signature false does not change that: Gmail's compose
// window puts the signature back when the draft is opened, so the closing still comes out twice. A server
// whose signature carries no name (a shared mailbox signed with a logo) is named in
// ~/.config/vera/hooks.json, {"gmail": {"typedClosingServers": ["<server>"]}}, and may type its closing.
//
// Fails open on anything unexpected: a guard that throws would block the call it inspects.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type ToolCallEvent = { toolName?: unknown; input?: unknown };
type ToolCallResult = { block: true; reason: string } | undefined;
type HookApi = {
	on(event: "tool_call", handler: (event: ToolCallEvent) => Promise<ToolCallResult>): void;
};

const GMAIL_TOOL = /(draft|send)_gmail_message$/;
/** Whether a Gmail tool name belongs to a listed server, in either naming: `mcp__<server>__<tool>`, or omp's `mcp__<server with _ for ->_<tool>`. */
function listedServer(name: string, servers: Set<string>): boolean {
	for (const server of servers) {
		if (name.startsWith(`mcp__${server}__`) || name.startsWith(`mcp__${server.replace(/-/g, "_")}_`)) return true;
	}
	return false;
}
const DEVICE_PATH = /^xd:\/\/(mcp__[\w-]+)$/;
const BREAKS = /<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi;
const TAGS = /<[^>]*>/g;
const SIGNOFF_LINE = /^(a presto|grazie|cordiali saluti|un saluto|saluti|best regards|kind regards|regards|thanks|best|cheers)$/i;

const FORMAT_REASON =
	'Gmail body must be HTML: pass body_format "html" with paragraphs in <p> and lists in <ol>/<ul>. ' +
	"A plain-text draft is hard-wrapped at about 70 columns when sent from Gmail, so the recipient sees broken lines.";
const SIGNOFF_REASON =
	"Do not type the closing: the account's Gmail signature adds it, and Gmail puts the signature back when a draft is opened " +
	"even with include_signature false. End the body on its last content sentence.";

/** The servers whose signature carries no name, from the machine's hooks.json; none when it is absent or unreadable. */
function typedClosingServers(): Set<string> {
	try {
		const config = join(homedir(), ".config", "vera", "hooks.json");
		const servers = asRecord(asRecord(JSON.parse(readFileSync(config, "utf8")))?.gmail)?.typedClosingServers;
		return new Set(Array.isArray(servers) ? servers.map(String) : []);
	} catch {
		return new Set();
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function decode(text: string): string {
	return text
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&quot;/gi, '"')
		.replace(/\u00a0/g, " ");
}

/** True when the body ends on a sign-off line followed by a short name line. */
function typesTheClosing(body: string): boolean {
	const lines = body
		.replace(BREAKS, "\n")
		.replace(TAGS, "")
		.split("\n")
		.map((line) => decode(line).trim())
		.filter(Boolean);
	if (lines.length < 2) return false;
	const closing = lines[lines.length - 2].replace(/^[ ,.!]+|[ ,.!]+$/g, "");
	const name = lines[lines.length - 1];
	const words = name.split(/\s+/).length;
	return SIGNOFF_LINE.test(closing) && name.length <= 40 && words >= 1 && words <= 3;
}

/** The tool name and arguments of a Gmail call, whether made directly or written to its xd:// device. */
function gmailCall(event: ToolCallEvent): { name: string; args: Record<string, unknown> } | undefined {
	const tool = typeof event.toolName === "string" ? event.toolName : "";
	const input = asRecord(event.input);
	if (!input) return undefined;
	if (GMAIL_TOOL.test(tool)) return { name: tool, args: input };
	if (tool !== "write") return undefined;
	const device = typeof input.path === "string" ? DEVICE_PATH.exec(input.path) : null;
	if (!device || !GMAIL_TOOL.test(device[1]) || typeof input.content !== "string") return undefined;
	const args = asRecord(JSON.parse(input.content));
	return args ? { name: device[1], args } : undefined;
}

export default function gmailFormatGuard(pi: HookApi): void {
	pi.on("tool_call", async (event) => {
		try {
			const call = gmailCall(event);
			if (!call) return undefined;
			if (call.args.body_format !== "html") return { block: true, reason: FORMAT_REASON };
			const body = typeof call.args.body === "string" ? call.args.body : "";
			if (!listedServer(call.name, typedClosingServers()) && typesTheClosing(body)) {
				return { block: true, reason: SIGNOFF_REASON };
			}
			return undefined;
		} catch {
			return undefined; // fail open
		}
	});
}

// The MCP tool surface over the workspace. Answers are JSON text. Who is calling (the person and the voice) comes only from the
// signed identity header of the call (`authorize`, `serviceAccess`): no tool takes either as an argument, and a stray argument
// is refused.
import { fitForModel } from "./image.mjs";

const echo = (value) => String(value).slice(0, 64);
const PATH = { type: "string", description: "A path inside your folder, relative, no `..`" };

const ALLOWED = {
  workspace_list: ["path"],
  workspace_read: ["path", "offset", "length", "encoding"],
  workspace_view_image: ["path"],
  workspace_write: ["path", "content", "encoding"],
  workspace_edit: ["path", "find", "replace"],
  workspace_move: ["from", "to"],
  workspace_delete: ["path"],
  workspace_search: ["query", "path"],
  workspace_stat: ["path"],
  workspace_import: ["url", "path", "overwrite"],
  workspace_save_attachment: ["file_id", "path", "overwrite"],
  workspace_send_to_chat: ["path"],
  /* `offline`, `folder` and `inputs` are not in the schema: they are the head's own, for the runs of Vera's rounds (docs/develop/servers/workspace.md, "Offline runs"). */
  workspace_run: ["runtime", "code", "timeoutSeconds", "secrets", "offline", "folder", "inputs"],
};

/**
 * `workspace` is `createWorkspace(...)` and `sandbox` is `createSandbox(...)` (`workspace_run`; without one the tool answers that it is not available). Two audiences, two ways in, and no third:
 *  - `authorize` (`serviceAccess({ aud: "workspace" }).authorize`): a voice's call; the identity must carry the voice, and the call sees that voice's folder only.
 *  - `authorizeFiles` (`serviceAccess({ aud: "workspace-files" }).authorize`): the person's Files page, which only the head signs for that audience; sees every folder.
 * An identity for neither audience, or a voice call with no voice, is refused: a caller that forgets the voice gets nothing, not everything.
 */
export function createTools({ workspace, sandbox, authorize, authorizeFiles, importLink = null }) {
  const definitions = [
    { name: "workspace_list", description: "List a folder of your workspace (name, type, size, modifiedAt). No path lists the top of your folder.", inputSchema: { type: "object", properties: { path: PATH }, additionalProperties: false } },
    {
      name: "workspace_read",
      description: "Read a file. Text by default (up to 1 MiB per call; a binary file is refused); encoding base64 reads bytes (up to 8 MiB per call). offset and length read a part; truncated says there is more.",
      inputSchema: { type: "object", properties: { path: PATH, offset: { type: "integer", minimum: 0 }, length: { type: "integer", minimum: 1 }, encoding: { type: "string", enum: ["utf8", "base64"] } }, required: ["path"], additionalProperties: false },
    },
    {
      name: "workspace_view_image",
      description: "Look at an image in your folder (png, jpeg, webp or gif, up to 25 MiB; a large picture comes back scaled down): the picture comes back for you to see, so you can check what a run rendered. Anything else is refused; read text with workspace_read.",
      inputSchema: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
    },
    {
      name: "workspace_write",
      description: "Write a file, creating its folders. A file that is there is moved to the trash first, so an overwrite can be undone. Text up to 1 MiB; encoding base64 for bytes up to 8 MiB. Refused past your storage quota.",
      inputSchema: { type: "object", properties: { path: PATH, content: { type: "string" }, encoding: { type: "string", enum: ["utf8", "base64"] } }, required: ["path", "content"], additionalProperties: false },
    },
    {
      name: "workspace_edit",
      description: "Replace the one place where find occurs exactly once in a text file (refused on zero or several matches). The previous version goes to the trash.",
      inputSchema: { type: "object", properties: { path: PATH, find: { type: "string" }, replace: { type: "string" } }, required: ["path", "find", "replace"], additionalProperties: false },
    },
    { name: "workspace_move", description: "Move or rename a file or folder inside your workspace. Refused when something is already at the destination.", inputSchema: { type: "object", properties: { from: PATH, to: PATH }, required: ["from", "to"], additionalProperties: false } },
    { name: "workspace_delete", description: "Delete a file or folder: it moves to a trash the person can restore from.", inputSchema: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false } },
    { name: "workspace_search", description: "Find files by name and lines of text files by content (case-insensitive substring), under path or everywhere in your folder. At most 100 matches.", inputSchema: { type: "object", properties: { query: { type: "string" }, path: PATH }, required: ["query"], additionalProperties: false } },
    { name: "workspace_stat", description: "Type, size and modification time of a path.", inputSchema: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false } },
    {
      name: "workspace_import",
      description:
        "Save a file a Google tool of yours handed back by link (the `http://localhost:<port>/attachments/<id>` that `get_gmail_attachment_content` or `get_drive_file_download_url` answers with) into your folder, byte for byte, without its content passing through the conversation. " +
        "Only such a link of a Google server you have is accepted, and only until it expires (an hour). A name that is taken is refused unless overwrite is true (the old file goes to the trash). Up to 25 MiB. Answers with the path, size, type and sha256, never the bytes.",
      inputSchema: {
        type: "object",
        properties: { url: { type: "string", description: "The link the Google tool answered with, unchanged" }, path: PATH, overwrite: { type: "boolean" } },
        required: ["url", "path"],
        additionalProperties: false,
      },
    },
    {
      name: "workspace_save_attachment",
      description:
        "Save a file of this conversation (one the person attached to a message, named by the `file_id` written under that message) into your folder, byte for byte, without its content passing through the conversation. " +
        "Only a file of this person and of this conversation is accepted. A name that is taken is refused unless overwrite is true (the old file goes to the trash). Up to 25 MiB. Without a path the file keeps its own name. Answers with the path, size, type and sha256, never the bytes.",
      inputSchema: {
        type: "object",
        properties: { file_id: { type: "string", description: "The id of the file, as written under the message" }, path: { ...PATH, description: "Where to save it in your folder; the file's own name when omitted" }, overwrite: { type: "boolean" } },
        required: ["file_id"],
        additionalProperties: false,
      },
    },
    {
      name: "workspace_send_to_chat",
      description:
        "Hand a file of your folder to the person as an attachment of your answer: it shows under the answer with a download, and nobody else can open it. Use it when the person asks for a file you made or changed. " +
        "The bytes go from your folder to the chat without passing through the conversation. Up to 25 MiB. Answers with the file's name, type and size and its `file_id`.",
      inputSchema: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
    },
    {
      name: "workspace_run",
      description:
        "Run code in a fresh container on your folder, which is its working directory and read-write: python (python3 -c), node (node -e) or shell (bash -c). Python, Node, git, curl, jq, pandoc, ffmpeg and the usual tools are installed. " +
        "The public internet is reached through a proxy that is already set up (pip, npm, uv, git, curl and Python's requests use it without being told): a private or internal address, or this installation's own services, is refused, and when a run had no network the answer says so under `network`. " +
        "A key the person gave your sandbox for a host is added to your requests to that host for you: call its API without a key, and never look for one. " +
        "A key that has to be a value in the code (a file an SDK reads, a password) is named in `secrets`: it is refused unless the person granted it to your sandbox, and the code reads it with `vera-lease` for as long as the run goes (`vera-lease get <key>`, `vera-lease file <key> <path> -- <command>`, `vera-lease env <key> -- <command>`; `vera-lease list` shows what this run may lease; add `--host <host>` for a key that asks first). A key that is added to requests for you cannot be named. " +
        "A file the code deletes or overwrites goes to the trash, where the person restores it from. The home (~) stays between calls, so what pip (it installs into ~/.local/pypkgs) and npm install -g put there is found next time. " +
        "Anything still running when the code ends is stopped. Answers with the exit code, the end of stdout and stderr, and the files the run created, changed and removed.",
      inputSchema: {
        type: "object",
        properties: {
          runtime: { type: "string", enum: ["python", "node", "shell"] },
          code: { type: "string", description: "The script (python, node) or the command line (shell). Up to 100 KiB: a longer script goes in a file first." },
          timeoutSeconds: { type: "integer", minimum: 1, description: "How long it may run before it is stopped. Defaults to, and may not pass, the installation's limit (five minutes unless an administrator raised it)." },
          secrets: { type: "array", items: { type: "string" }, maxItems: 16, description: "Names of the keys this run may lease with vera-lease. Each must be granted to your sandbox; the run loses them when it ends." },
        },
        required: ["runtime", "code"],
        additionalProperties: false,
      },
    },
  ];
  const METHOD = { workspace_list: "list", workspace_read: "read", workspace_write: "write", workspace_edit: "edit", workspace_move: "move", workspace_delete: "delete", workspace_search: "search", workspace_stat: "stat" };

  async function call(name, args, ctx) {
    const allowed = typeof name === "string" && Object.hasOwn(ALLOWED, name) ? ALLOWED[name] : null;
    if (!allowed) return { isError: true, text: `unknown tool: ${echo(name)}` };
    if (args === null || typeof args !== "object" || Array.isArray(args)) return { isError: true, text: "arguments must be an object" };
    const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
    if (unknown.length) return { isError: true, text: `unknown argument(s) for ${name}: ${unknown.slice(0, 8).map(echo).join(", ")}; allowed: ${allowed.join(", ")}` };
    const headers = ctx?.headers ?? {};
    let caller;
    const asVoice = authorize(headers);
    if (asVoice.ok) {
      if (!asVoice.caller.voice) return { isError: true, text: "this identity names no agent: an agent's call must carry its agent, and the person's view is the Files page's" };
      caller = asVoice.caller;
    } else {
      const asPerson = authorizeFiles(headers);
      if (!asPerson.ok) return { isError: true, text: asVoice.reason };
      if (asPerson.caller.voice) return { isError: true, text: "a Files page identity names no agent" };
      caller = asPerson.caller;
    }
    if (name === "workspace_run" && !sandbox) return { isError: true, text: "this workspace runs no code" };
    if (name === "workspace_import" && !caller.voice) return { isError: true, text: "a file is imported into an agent's folder: the Files page imports nothing" };
    if (name === "workspace_import" && !importLink) return { isError: true, text: "this workspace imports no links" };
    // These two move bytes between the chat's file store and this folder, which only the head can reach: it carries them out itself (`api/server/services/mcpWorkspaceChat.js`) and uses `POST /v1/put` and `GET /v1/file`.
    if (name === "workspace_save_attachment" || name === "workspace_send_to_chat") return { isError: true, text: `${name} is carried out by the chat head and has no meaning outside a chat turn; use workspace_write or workspace_read here` };
    if (name === "workspace_view_image") {
      const r = await workspace.readImage(caller, args);
      if (!r.ok) return { isError: true, text: r.error };
      const seen = await fitForModel(r.buffer, r.mimeType);
      if (!seen.ok) return { isError: true, text: "that file is not a png, jpeg, webp or gif image; read text with workspace_read" };
      // `size`, `width` and `height` are the file's own; `shown` says what the picture below actually is when it was shrunk.
      const shrunk = seen.buffer !== r.buffer;
      const text = { path: r.path, size: r.size, type: r.mimeType, width: seen.width, height: seen.height, ...(shrunk ? { shown: { type: seen.mimeType, bytes: seen.buffer.length } } : {}) };
      return { isError: false, text: JSON.stringify(text), image: { data: seen.buffer.toString("base64"), mimeType: seen.mimeType } };
    }
    const { ok, error, ...rest } = await (name === "workspace_run" ? sandbox.run(caller, args) : name === "workspace_import" ? importLink(caller, args) : workspace[METHOD[name]](caller, args));
    return ok ? { isError: false, text: JSON.stringify(rest, null, 2) } : { isError: true, text: error };
  }
  return { definitions, call };
}

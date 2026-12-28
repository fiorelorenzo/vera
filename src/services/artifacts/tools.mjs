// The MCP tool surface over the artifacts store: what an agent calls to show the owner
// something. Answers are JSON text. Publishing is one call, html in the argument, so an agent with no
// shell on the box (the chat voice, a remote session) can use it as well as one that does.
import { ArtifactError, LIMITS } from "./store.mjs";

import { chatStrings } from "../../render/chat-strings.mjs";

const ok = (value) => ({ isError: false, text: JSON.stringify(value, null, 2) });
const fail = (text) => ({ isError: true, text });
/** The preview the head draws under a publish: the artifact as it is now, and a button to its page (`docs/develop/head/mcp-calls.md`, "A surface in a tool result"). */
function previewOf(published, { title, project, question }, strings) {
  const card = {
    id: "root",
    component: "vera.ObjectPreview",
    title,
    subtitle: [project, question].filter(Boolean).join(" · "),
    ...(published.thumbnail ? { image: `/api/artifacts/items/${published.slug}/thumb` } : {}),
    ...(published.toAnswer > 0 ? { facts: [{ label: strings.answered, value: `0/${published.toAnswer}` }] } : {}),
    variant: "large",
    action: { event: { name: "open", context: { url: `/artifacts/${published.slug}` } } },
  };
  return { messages: [{ version: "1.0", createSurface: { surfaceId: "artifact", components: [card] } }] };
}

const SLUG_FIELD = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,62}$", description: "The artifact id: lowercase letters, digits and hyphens, 2 to 63 characters, e.g. `<project>-<surface>`" };

const ALLOWED = {
  publish_artifact: ["slug", "title", "project", "question", "questions", "conversationId", "by", "html", "files", "sheet", "replace", "expiresInDays", "thumbnail"],
  list_artifacts: [],
  get_artifact: ["slug", "includeHtml"],
  close_artifact: ["slug"],
};

/**
 * `authorize(headers)` says who is calling (`{ ok: true, caller }` or `{ ok: false, reason }`, `serviceAccess`): the person is read
 * from the signed identity header of the call and from nowhere else, never from an argument.
 * @param {{ store: ReturnType<import("./store.mjs").createArtifactStore>, baseUrl?: string, authorize: (headers: object) => { ok: boolean, caller?: object, reason?: string } }} deps
 */
export function createTools({ store, baseUrl = "", authorize, strings = chatStrings("en").artifact }) {
  const urlOf = (slug) => (baseUrl ? `${baseUrl.replace(/\/+$/, "")}/${slug}` : undefined);
  const shown = (m) => ({ slug: m.slug, title: m.title, project: m.project, question: m.question, answered: m.answered, total: m.total, optionalAnswered: m.optionalAnswered, optionalTotal: m.optionalTotal, by: m.by, createdAt: m.createdAt, expiresAt: m.expiresAt, seen: m.seen, hasThumb: m.hasThumb, role: m.role, ...(m.role === "owner" ? { shared: Boolean(m.share?.everyone || m.share?.users?.length || m.share?.teams?.length) } : {}), url: urlOf(m.slug) });

  const definitions = [
    {
      name: "publish_artifact",
      description: `Publish ONE self-contained HTML page (inline CSS and SVG, no CDN, no fetch) for the owner. An artifact either only shows something (a mockup, a diagram, a report) or also asks: with no \`questions\` it asks nothing and shows no question on its page. It appears on the Artifacts page of their assistant and they are notified once. Returns its link. The page is stored as written and only ever shown inside a sandboxed frame. Put what you need decided in \`questions\` (up to ${LIMITS.questions}; each a multiple choice with its options, or open; \`optional: true\` marks one the person may skip): the person answers each one on the artifact's page, and when every question is answered their answers are posted into this conversation; when only optional ones are left they can send what they have, and a skipped optional question is marked skipped. \`get_artifact\` returns the answers (and which optional questions were skipped), so call it before you act on them. \`question\` is an optional one-line caption (up to ${LIMITS.question} characters; with \`questions\` it defaults to the first). When you asked, send them the link, one line per option, your recommendation and the question, and close the artifact once the decision is recorded (close_artifact). Publishing over an existing id needs replace=true and discards its answers.`,
      inputSchema: {
        type: "object",
        properties: {
          slug: SLUG_FIELD,
          title: { type: "string", description: `Up to ${LIMITS.title} characters. A new page is pushed with its first 40 as the notification's title` },
          project: { type: "string", description: `The project it belongs to, up to ${LIMITS.project} characters` },
          question: { type: "string", description: "Optional one-line caption" },
          questions: {
            type: "array",
            description: `What you need decided, answered on the artifact's page. Up to ${LIMITS.questions}. A multiple choice has \`options\` (2 to ${LIMITS.options}, each up to ${LIMITS.option} characters, the person picks one); a question with no options is open (a text answer up to ${LIMITS.answer} characters).`,
            items: {
              type: "object",
              properties: {
                id: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,31}$", description: "What its answer is filed under. Default q1, q2, ..." },
                text: { type: "string", description: `The question, up to ${LIMITS.question} characters` },
                kind: { type: "string", enum: ["choice", "open"], description: "Default: choice when options are given, else open" },
                options: { type: "array", items: { type: "string" } },
                optional: { type: "boolean", description: "true: the person may leave it unanswered. Default false (required)" },
              },
              required: ["text"],
              additionalProperties: false,
            },
          },
          conversationId: { type: "string", description: "The conversation the answers are posted into. Leave it out: the conversation you are in is recorded by itself. Only for a caller that is not a chat" },
          by: { type: "string", description: "Who publishes it (an agent name). Default `agent`" },
          html: { type: "string", description: "The page: a complete HTML document, shown as index.html" },
          files: {
            type: "array",
            description: "Assets the page references by relative path (images, css). A text file is `content`, a binary one `contentBase64`. `thumb.png` supplies the thumbnail; without it the service renders one when it can.",
            items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" } }, required: ["path"], additionalProperties: false },
          },
          sheet: { type: "string", description: "Optional base64 PNG of the whole sheet, stored beside the page as sheet.png" },
          replace: { type: "boolean", description: "Overwrite an open artifact with this id" },
          expiresInDays: { type: ["integer", "null"], minimum: 1, maximum: 365, description: "Days until it deletes itself. Leave it off for a decision that should clear itself (the default, 14 days); set null for something meant to stay, like a report or a reference, which never expires" },
          thumbnail: { type: "boolean", description: "false skips rendering a thumbnail. Default true" },
        },
        required: ["slug", "title", "project", "html"],
        additionalProperties: false,
      },
    },
    { name: "list_artifacts", description: "The open artifacts, newest first: yours and the ones shared with you. Each has its id, title, project, caption (when it has one), how many of its required questions are answered (answered of total; optionalAnswered of optionalTotal for the optional ones), who published it, when, when it expires (`expiresAt`, null for never), whether you have opened it (seen), your `role` (`owner` or `reader`; a reader opens it read only and cannot answer or close it), for yours `shared` (true when it is shared with anyone), and the link.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    {
      name: "get_artifact",
      description: "One open artifact, yours or shared with you: its manifest, your `role`, whether you have opened it, its files and its questions with the answers given so far (`questions[]`: `optional` is true for one the person may skip, `answer.value` is the answer, no `answer` on one not answered: for an optional one that is a skip; `complete` says every required one is answered, `allAnswered` that every question is). includeHtml=true also returns the page's html.",
      inputSchema: { type: "object", properties: { slug: SLUG_FIELD, includeHtml: { type: "boolean" } }, required: ["slug"], additionalProperties: false },
    },
    {
      name: "close_artifact",
      description: "Delete an open artifact for good, once the decision it asked for is recorded where it belongs (the repo's decisions file, an issue, memory). It cannot be undone. Only for an artifact of yours (`role: owner`): one shared with you to read is refused.",
      inputSchema: { type: "object", properties: { slug: SLUG_FIELD }, required: ["slug"], additionalProperties: false },
    },
  ];

  async function call(name, args, ctx) {
    const allowed = ALLOWED[name];
    if (!allowed) return fail(`unknown tool: ${String(name).slice(0, 64)}`);
    if (!args || typeof args !== "object" || Array.isArray(args)) return fail("arguments must be an object");
    const extra = Object.keys(args).filter((k) => !allowed.includes(k));
    if (extra.length) return fail(`unknown argument(s): ${extra.map((k) => k.slice(0, 64)).join(", ")}`);
    const who = authorize(ctx?.headers ?? {});
    if (!who.ok) return fail(who.reason);
    const caller = who.caller;
    try {
      if (name === "publish_artifact") {
        const r = await store.publish(args, caller, { conversationId: ctx?.conversationId ?? undefined });
        return { ...ok({ slug: r.slug, url: urlOf(r.slug), createdAt: r.createdAt, expiresAt: r.expiresAt, warnings: r.warnings }), surface: previewOf(r, args, strings) };
      }
      if (name === "list_artifacts") {
        const items = await store.list(caller);
        return ok({ count: items.length, items: items.map(shown) });
      }
      if (name === "get_artifact") {
        const m = await store.get(args.slug, { html: args.includeHtml === true }, caller);
        return ok({ ...shown(m), questions: m.questions, complete: m.complete, allAnswered: m.allAnswered, ...(m.conversationId ? { conversationId: m.conversationId } : {}), ...(m.postedAt ? { postedAt: m.postedAt } : {}), files: m.files, ...(m.html === undefined ? {} : { html: m.html }) });
      }
      return ok(await store.close(args.slug, caller));
    } catch (error) {
      if (error instanceof ArtifactError) return fail(`${error.code}: ${error.message}`);
      return fail("internal error");
    }
  }

  return { definitions, call };
}

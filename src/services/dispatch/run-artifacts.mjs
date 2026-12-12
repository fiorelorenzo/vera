// A dispatched run's artifacts (LOR-731): the run's own channel (`/worker/<id>`, `server.mjs`) publishes, lists and reads back artifacts through the artifacts
// service (docs/servers/artifacts.md), stamped with the run's person and the run's id, and never with the box owner's operator key.
//
//   - The person is the run's `userId`, signed into the call as the head signs a signed-in person (`x-assistant-identity`, audience `artifacts`, minted here
//     with the identity key the dispatch server already holds). With one user nothing is signed and nothing is stamped, as for every other writer.
//   - The run is the `x-assistant-run` header, set here and never taken from the model's arguments.
//   - The bearer is the service's own key (`ARTIFACTS_API_KEY`), which with several users is a 401 without the identity: a worker cannot publish as anybody else.
//   - What a run reads back is only what it published itself: another artifact of the same person is "not found" to it.
import { signIdentity } from "../../secrets/identity.mjs";
import { ownerEmail, normalizeEmail } from "../../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";

/** The tools of the run's channel that are about artifacts, and the arguments each takes: the service's own `publish_artifact` minus what the run is not to set. */
export const RUN_ARTIFACT_TOOLS = [
  {
    name: "publish_artifact",
    description: "Show the person who asked for this assignment something to look at and decide on: a mockup, an option sheet or a diagram as ONE self-contained HTML page (inline CSS and SVG, no CDN, no fetch). It is stamped with this assignment, appears on its card and on their Artifacts page, and they are notified once. Returns its link. Publishing over an artifact of this assignment needs replace=true.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,62}$", description: "The artifact id: lowercase letters, digits and hyphens, 2 to 63 characters" },
        title: { type: "string" },
        question: { type: "string", description: "The one question they are asked" },
        html: { type: "string", description: "The page: a complete HTML document" },
        files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" } }, required: ["path"], additionalProperties: false } },
        replace: { type: "boolean" },
      },
      required: ["slug", "title", "question", "html"],
      additionalProperties: false,
    },
  },
  { name: "list_artifacts", description: "The artifacts this assignment published, newest first: id, title, question, whether they opened it, and the link.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  {
    name: "get_artifact",
    description: "One artifact this assignment published: its manifest and files. includeHtml=true also returns the page.",
    inputSchema: { type: "object", properties: { slug: { type: "string" }, includeHtml: { type: "boolean" } }, required: ["slug"], additionalProperties: false },
  },
];

const PUBLISH_FIELDS = ["slug", "title", "question", "html", "files", "replace"];

/** The email of the person a run is for, which the signed identity needs: the inbox sender that names the user, else the owner's for the owner's id. */
export function emailOfUser(tenant, userId) {
  const sender = (tenant?.inbox?.senders ?? []).find((s) => s.userId === userId);
  if (sender?.email) return normalizeEmail(sender.email);
  return userId === ownerUserIdOf(tenant) ? ownerEmail(tenant) : null;
}

/**
 * @param {{ baseUrl: string, token: () => string, tenant: object, identityKey?: () => string | null, project?: string, fetchFn?: typeof fetch }} deps
 *   `baseUrl` is the service's origin (`http://127.0.0.1:8327`); `token` its bearer, read per call.
 */
export function createRunArtifacts({ baseUrl, token, tenant, identityKey = () => null, project = "dispatch", fetchFn = fetch }) {
  function headers(runId, userId) {
    const out = { authorization: `Bearer ${token()}`, "content-type": "application/json", "x-assistant-run": runId };
    const email = userId ? emailOfUser(tenant, userId) : ownerEmail(tenant);
    const key = identityKey();
    if (!email || !key) throw new Error("this assignment's person cannot be identified to the artifacts service, so nothing was published");
    out["x-assistant-identity"] = signIdentity({ uid: userId ?? ownerUserIdOf(tenant), email, aud: "artifacts" }, key);
    return out;
  }
  async function call(method, path, runId, userId, body) {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}${path}`, { method, headers: headers(runId, userId), ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: { message: text.slice(0, 200) } };
    }
    if (!res.ok) throw new Error(`${parsed?.error?.code ?? res.status}: ${parsed?.error?.message ?? "the artifacts service refused"}`);
    return parsed;
  }
  const mine = (runId, item) => item?.runId === runId;
  return {
    async publish(runId, userId, args, { conversationId } = {}) {
      const extra = Object.keys(args ?? {}).filter((k) => !PUBLISH_FIELDS.includes(k));
      if (extra.length) throw new Error(`unknown argument(s): ${extra.map((k) => k.slice(0, 40)).join(", ")}`);
      const body = { ...args, project, by: runId, ...(conversationId ? { conversationId } : {}) };
      return await call("POST", "/artifacts", runId, userId, body);
    },
    async list(runId, userId) {
      const out = await call("GET", "/artifacts", runId, userId);
      const items = (out.items ?? []).filter((m) => mine(runId, m));
      return { count: items.length, items };
    },
    async get(runId, userId, slug, includeHtml) {
      if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) throw new Error("invalid slug");
      const item = await call("GET", `/artifacts/${slug}${includeHtml ? "?html=1" : ""}`, runId, userId);
      if (!mine(runId, item)) throw new Error("not_found: no such artifact of this assignment");
      return item;
    },
  };
}

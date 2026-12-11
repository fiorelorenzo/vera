// What the skills service's two HTTP APIs (the team's skills, LOR-707, and each person's library, LOR-919) share: the error
// they answer with, how a JSON body is read and bounded, and how a field is checked before it reaches the store.

const MAX_BODY = 1_000_000;
/** A request that carries a skill's whole folder: 2,000,000 bytes of files (`LIBRARY_LIMITS.bytes`), a third more as base64, and the JSON around them. */
export const MAX_FOLDER_BODY = 6_000_000;
export const SHA = /^[0-9a-f]{7,40}$/;

export class HttpError extends Error {
  constructor(status, message, code = "invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function readJson(req, max = MAX_BODY) {
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) throw new HttpError(415, "send application/json", "unsupported");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, "the request is too large", "too_large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new HttpError(400, "the body is not a JSON object");
  }
}

export const asText = (value, label) => {
  if (value !== undefined && typeof value !== "string") throw new HttpError(400, `${label} must be text`);
  return value;
};

/** The references a write names, or undefined when it names none (the existing ones stay). */
export function referencesOf(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((r) => r === null || typeof r !== "object" || typeof r.name !== "string" || typeof r.content !== "string")) {
    throw new HttpError(400, "references must be a list of { name, content }");
  }
  return value.map((r) => ({ name: r.name, content: r.content }));
}

/** The files a write names (`{ path, content | contentBase64 }` each), or undefined when it names none (the existing ones stay). The shape is checked here; the paths and the bytes are the library's. */
export function filesOf(value) {
  if (value === undefined) return undefined;
  const ok = (f) => f !== null && typeof f === "object" && typeof f.path === "string" && (f.content === undefined || typeof f.content === "string") && (f.contentBase64 === undefined || typeof f.contentBase64 === "string");
  if (!Array.isArray(value) || value.length > 200 || !value.every(ok)) throw new HttpError(400, "files must be a list of { path, content } or { path, contentBase64 }");
  return value.map((f) => ({ path: f.path, ...(f.content !== undefined ? { content: f.content } : {}), ...(f.contentBase64 !== undefined ? { contentBase64: f.contentBase64 } : {}) }));
}

/** Writes a JSON answer the way both APIs do: no caching, no sniffing. */
export function sendJson(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

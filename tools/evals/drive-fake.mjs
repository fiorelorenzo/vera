// A fake of the part of Google's Drive v3 API that the Google Workspace MCP server's Drive reads call (`files.list`, `files.get`, the media
// download, `files.export`, `drives.list`), for tests of how a voice finds and reads a document in a company archive. Plain node, loopback
// only, no dependency; it never talks to Google and no real account is behind it.
//
// What it is strict about, because a voice's query that Google refuses (or matches differently) is exactly what the tests exist to catch:
//
//   - the `q` grammar: terms and operators are Google's table (https://developers.google.com/workspace/drive/api/guides/ref-search-terms); a
//     term used with an operator it does not take, a value in double quotes, an unquoted string, a date without a time, an `and` with nothing
//     after it: all answer 400 `Invalid Value`, as Google does;
//   - the matching rules that page documents: `name contains` matches the start of a word of the name (`Hello` finds `HelloWorld`, `World` does
//     not); `fullText contains` matches whole words of the name, the description and the file's text, or a phrase when the value holds
//     one in double quotes; `'<id>' in parents` matches direct children only; `trashed` defaults to nothing (the caller says it);
//   - who can see what: a file is visible to the people on its `acl`, or to the members of its shared drive; the bearer says who asks
//     (`Bearer fake-token-of-<email>`), and a file the asker cannot see is absent from a list and `404` on a get, whatever the query;
//   - corpora: the default (`user`) does not reach into shared drives, `drive` needs a `driveId`, `allDrives` reaches everything the asker
//     is a member of. This is deliberately the strict reading: the real default's reach into shared drives is not something to rely on.
//
// What it simplifies, and a test must not read more into it: a multi-word `name contains` value matches when every word prefix-matches some word of the
// name; unquoted words in a `fullText` value must all be present; accents are not folded; the `has` operator (custom properties) is refused as
// unsupported; `corpora=domain` is refused. Google's own OCR index of a scanned file is the file's `ocr` text, when it has one.
import { createServer } from "node:http";

export const FOLDER = "application/vnd.google-apps.folder";
export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const PDF = "application/pdf";

const FIELDS = ["id", "name", "mimeType", "webViewLink", "iconLink", "modifiedTime", "createdTime", "size", "driveId", "lastModifyingUser", "permissions", "parents"];

// ---- the PDFs the fake serves --------------------------------------------------------------------------------------------

/** A PDF with one Helvetica line per page (a text layer), or, for a line that is `null`, a page that is only a drawn rectangle (a scan has no text). */
export function pdfOf(pages) {
  const kids = pages.map((_, i) => `${5 + 2 * i} 0 R`).join(" ");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", null];
  pages.forEach((line, i) => {
    const stream = line === null ? "0.9 g 40 40 500 700 re f" : `BT /F1 12 Tf 50 700 Td (${line.replace(/([()\\])/g, "\\$1")}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${6 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    if (object === null) return 0;
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => (o ? `${String(o).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n")).join("")}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

/** The text layer of a PDF made by `pdfOf`, pages joined by a blank line as the server's pypdf extraction does; null when no page has text. */
export function textLayerOf(bytes) {
  const pages = [...bytes.toString("latin1").matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, "$1"));
  return pages.length > 0 ? pages.join("\n\n") : null;
}

// ---- the query language --------------------------------------------------------------------------------------------------

export class InvalidQuery extends Error {}

const STRING_TERMS = { name: ["contains", "=", "!="], fullText: ["contains"], mimeType: ["contains", "=", "!="] };
const TIME_TERMS = ["modifiedTime", "createdTime", "viewedByMeTime"];
const COMPARE = ["<", "<=", "=", "!=", ">", ">="];
const BOOL_TERMS = ["trashed", "starred", "sharedWithMe"];
const SET_TERMS = ["parents", "owners", "writers", "readers"];
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

function tokenize(q) {
  const tokens = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i];
    if (/\s/.test(c)) i++;
    else if (c === "(" || c === ")") tokens.push({ kind: c }), i++;
    else if (c === "'") {
      let value = "";
      i++;
      while (i < q.length && q[i] !== "'") {
        if (q[i] === "\\") i++;
        if (i >= q.length) break;
        value += q[i++];
      }
      if (q[i] !== "'") throw new InvalidQuery("unterminated string");
      i++;
      tokens.push({ kind: "string", value });
    } else if (c === '"') throw new InvalidQuery("a string is surrounded by single quotes");
    else if (/[<>!=]/.test(c)) {
      const op = /^(<=|>=|!=|<|>|=)/.exec(q.slice(i))?.[1];
      if (!op) throw new InvalidQuery(`unknown operator at ${i}`);
      tokens.push({ kind: "op", value: op });
      i += op.length;
    } else if (/[A-Za-z_.]/.test(c)) {
      const word = /^[A-Za-z_.]+/.exec(q.slice(i))[0];
      tokens.push({ kind: "word", value: word });
      i += word.length;
    } else throw new InvalidQuery(`unexpected character ${c}`);
  }
  return tokens;
}

/** Parses `q` into a tree of `{ and | or | not | cond }`; throws InvalidQuery with the reason. */
export function parseQuery(q) {
  const tokens = tokenize(q);
  let at = 0;
  const peek = () => tokens[at];
  const word = (value) => peek()?.kind === "word" && peek().value === value;
  const take = (kind) => {
    const t = tokens[at++];
    if (t?.kind !== kind) throw new InvalidQuery(`expected ${kind}`);
    return t;
  };
  function or() {
    let left = and();
    while (word("or")) at++, (left = { or: [left, and()] });
    return left;
  }
  function and() {
    let left = unary();
    while (word("and")) at++, (left = { and: [left, unary()] });
    return left;
  }
  function unary() {
    if (word("not")) return at++, { not: unary() };
    if (peek()?.kind === "(") {
      at++;
      const inner = or();
      take(")");
      return inner;
    }
    return condition();
  }
  function condition() {
    const first = peek();
    if (first?.kind === "string") {
      at++;
      if (!word("in")) throw new InvalidQuery("a string on the left needs `in <collection>`");
      at++;
      const term = take("word").value;
      if (!SET_TERMS.includes(term)) throw new InvalidQuery(`${term} is not a collection`);
      return { cond: { term, op: "in", value: first.value } };
    }
    const term = take("word").value;
    if (word("has")) throw Object.assign(new InvalidQuery("`has` is not supported by this fake"), { unsupported: true });
    const op = word("contains") ? (at++, "contains") : take("op").value;
    const allowed = STRING_TERMS[term] ?? (TIME_TERMS.includes(term) ? COMPARE : BOOL_TERMS.includes(term) ? ["=", "!="] : null);
    if (!allowed) throw new InvalidQuery(`${term} is not a query term`);
    if (!allowed.includes(op)) throw new InvalidQuery(`${term} does not take ${op}`);
    if (STRING_TERMS[term]) return { cond: { term, op, value: take("string").value } };
    if (TIME_TERMS.includes(term)) {
      const { value } = take("string");
      if (!RFC3339.test(value)) throw new InvalidQuery(`${value} is not an RFC 3339 date with a time`);
      return { cond: { term, op, value: Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`) } };
    }
    const flag = take("word").value;
    if (flag !== "true" && flag !== "false") throw new InvalidQuery(`${term} is true or false`);
    return { cond: { term, op, value: flag === "true" } };
  }
  const tree = or();
  if (at !== tokens.length) throw new InvalidQuery("trailing text");
  return tree;
}

const wordsOf = (text) => String(text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function matchFullText(file, value) {
  const have = wordsOf([file.name, file.description, file.text ?? (file.bytes && file.mimeType === PDF ? textLayerOf(file.bytes) : null), file.ocr].filter(Boolean).join(" "));
  const phrases = [...value.matchAll(/"([^"]*)"/g)].map((m) => wordsOf(m[1]));
  const loose = wordsOf(value.replace(/"[^"]*"/g, " "));
  const hasPhrase = (p) => p.length > 0 && have.some((_, i) => p.every((w, j) => have[i + j] === w));
  return phrases.every(hasPhrase) && loose.every((w) => have.includes(w));
}

function matchCondition({ term, op, value }, file, who) {
  const compare = (a, b) => ({ "=": a === b, "!=": a !== b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b })[op];
  switch (term) {
    case "name": {
      const name = String(file.name).toLowerCase();
      if (op === "=") return name === value.toLowerCase();
      if (op === "!=") return name !== value.toLowerCase();
      const have = wordsOf(name);
      return wordsOf(value).every((w) => have.some((h) => h.startsWith(w)));
    }
    case "fullText":
      return matchFullText(file, value);
    case "mimeType":
      return op === "contains" ? file.mimeType.includes(value) : compare(file.mimeType, value);
    case "modifiedTime":
    case "createdTime":
      return compare(Date.parse(file[term]), value);
    case "viewedByMeTime":
      return false;
    case "trashed":
      return compare(Boolean(file.trashed), value);
    case "starred":
      return compare(Boolean(file.starred), value);
    case "sharedWithMe":
      return compare(Boolean(file.acl?.includes(who)) && !file.owners?.includes(who), value);
    case "parents":
      return (file.parents ?? []).includes(value);
    case "owners":
      return (file.owners ?? []).includes(value);
    case "writers":
    case "readers":
      return (file.acl ?? []).includes(value);
    default:
      return false;
  }
}

function evaluate(tree, file, who) {
  if (tree.cond) return matchCondition(tree.cond, file, who);
  if (tree.and) return tree.and.every((t) => evaluate(t, file, who));
  if (tree.or) return tree.or.some((t) => evaluate(t, file, who));
  return !evaluate(tree.not, file, who);
}

// ---- the server ------------------------------------------------------------------------------------------------------------

/**
 * @param {{
 *   drives?: Array<{ id: string, name: string, members: string[] }>,
 *   files: Array<{ id: string, name: string, mimeType: string, parents?: string[], driveId?: string, acl?: string[], owners?: string[], trashed?: boolean,
 *                  createdTime: string, modifiedTime: string, description?: string, bytes?: Buffer, text?: string, ocr?: string }>,
 * }} corpus a file with `driveId` lives in that shared drive; one without lives in the My Drive of its `owners`. `text` is the content of a Google Doc
 *   (what an export answers); the text of a PDF is its own text layer, and `ocr` is what Google's own index recognised in a scan.
 */
export function createDriveFake({ drives = [], files }) {
  const requests = [];
  const byId = new Map(files.map((f) => [f.id, f]));
  const emailOf = (req) => /^Bearer fake-token-of-(\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
  const sendJson = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res, status, message, debug) => sendJson(res, status, { error: { code: status, message, errors: [{ message, domain: "global", reason: status === 404 ? "notFound" : "invalid", ...(debug ? { debug } : {}) }] } });
  const memberOf = (file, who) => (file.driveId ? drives.find((d) => d.id === file.driveId)?.members.includes(who) : false);
  const canSee = (file, who) => who !== null && ((file.acl ?? []).includes(who) || (file.owners ?? []).includes(who) || Boolean(memberOf(file, who)));
  const shape = (file, wanted) => {
    const out = { id: file.id, name: file.name, mimeType: file.mimeType, ...(file.parents ? { parents: file.parents } : {}), webViewLink: `https://drive.example.test/file/d/${file.id}/view`, modifiedTime: file.modifiedTime, createdTime: file.createdTime, ...(file.bytes ? { size: String(file.bytes.length) } : {}), ...(file.driveId ? { driveId: file.driveId } : {}) };
    return Object.fromEntries(Object.entries(out).filter(([key]) => wanted.has(key)));
  };
  const wantedFields = (fields) => new Set(fields ? FIELDS.filter((f) => new RegExp(`(^|[(,\\s])${f}\\b`).test(fields)) : FIELDS);

  function list(res, url, who) {
    const p = url.searchParams;
    let tree = null;
    if (p.get("q")) {
      try {
        tree = parseQuery(p.get("q"));
      } catch (e) {
        if (e instanceof InvalidQuery) return fail(res, 400, "Invalid Value", e.message);
        throw e;
      }
    }
    const corpora = p.get("corpora") ?? "user";
    const driveId = p.get("driveId");
    if (!["user", "drive", "allDrives"].includes(corpora)) return fail(res, 400, "Invalid Value", `corpora ${corpora} is not supported by this fake`);
    if (corpora === "drive" && !driveId) return fail(res, 400, "Invalid Value", "corpora=drive needs a driveId");
    if (driveId && corpora !== "drive") return fail(res, 400, "Invalid Value", "driveId needs corpora=drive");
    const allDrives = p.get("includeItemsFromAllDrives") === "true" && p.get("supportsAllDrives") === "true";
    const inScope = (f) => {
      if (!canSee(f, who)) return false;
      if (corpora === "drive") return f.driveId === driveId;
      if (corpora === "allDrives") return allDrives || !f.driveId;
      return !f.driveId;
    };
    let hits = files.filter((f) => inScope(f) && (tree === null || evaluate(tree, f, who)));
    const order = (p.get("orderBy") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const key of order.toReversed()) {
      const [field, dir] = key.split(/\s+/);
      if (!["name", "name_natural", "modifiedTime", "createdTime", "folder"].includes(field)) return fail(res, 400, "Invalid Value", `orderBy ${field}`);
      const value = (f) => (field === "folder" ? (f.mimeType === FOLDER ? 0 : 1) : field === "name_natural" ? f.name.toLowerCase() : (f[field] ?? "").toString().toLowerCase());
      hits = hits.toSorted((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) * (dir === "desc" ? -1 : 1));
    }
    const size = Math.min(Number(p.get("pageSize") ?? 100), 1000);
    const start = p.get("pageToken") ? Number(Buffer.from(p.get("pageToken"), "base64url").toString()) : 0;
    const page = hits.slice(start, start + size);
    const wanted = wantedFields(p.get("fields"));
    sendJson(res, 200, { kind: "drive#fileList", files: page.map((f) => shape(f, wanted)), ...(start + size < hits.length ? { nextPageToken: Buffer.from(String(start + size)).toString("base64url") } : {}) });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fake");
    const who = emailOf(req);
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), as: who });
    if (who === null) return fail(res, 401, "Invalid Credentials");
    const route = /^\/drive\/v3\/(files|drives)(?:\/([^/]+?)(\/export)?)?$/.exec(url.pathname);
    if (req.method !== "GET" || !route) return fail(res, 404, "Not Found");
    const [, collection, id, exporting] = route;
    if (collection === "drives") {
      let tree = null;
      try {
        tree = url.searchParams.get("q") ? parseQuery(url.searchParams.get("q")) : null;
      } catch (e) {
        if (e instanceof InvalidQuery) return fail(res, 400, "Invalid Value", e.message);
        throw e;
      }
      const mine = drives.filter((d) => d.members.includes(who) && (tree === null || evaluate(tree, { name: d.name, mimeType: "" }, who)));
      return sendJson(res, 200, { kind: "drive#driveList", drives: mine.map(({ id: driveId, name }) => ({ id: driveId, name })) });
    }
    if (!id) return list(res, url, who);
    const file = byId.get(id);
    if (!file || !canSee(file, who)) return fail(res, 404, `File not found: ${id}.`);
    if (exporting) {
      if (file.mimeType !== GOOGLE_DOC) return fail(res, 403, "Export only supports Docs Editors files.");
      res.writeHead(200, { "content-type": url.searchParams.get("mimeType") ?? "text/plain" });
      return res.end(file.text ?? "");
    }
    if (url.searchParams.get("alt") === "media") {
      if (file.mimeType.startsWith("application/vnd.google-apps.")) return fail(res, 403, "Only files with binary content can be downloaded. Use Export with Docs Editors files.");
      res.writeHead(200, { "content-type": file.mimeType });
      return res.end(file.bytes ?? Buffer.alloc(0));
    }
    return sendJson(res, 200, shape(file, wantedFields(url.searchParams.get("fields"))));
  });

  return {
    requests,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

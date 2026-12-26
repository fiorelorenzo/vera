// The Drive reads of the Google Workspace MCP server, as the pinned release (`ghcr.io/taylorwilsdon/google_workspace_mcp:1.28.0`, `deploy/compose/compose.yml`)
// answers them, over the Drive API fake (`drive-fake.mjs`). It exists so a test can drive the same calls a voice makes, with the same arguments, and read
// what the voice would read: the free-text wrapping, the trashed default, the text of a hit list, the three kinds of content (text, a scan's hint, an
// image) and the download link. Each function names the function of `gdrive/drive_tools.py` at v1.28.0 it follows; when the pin moves, read those again.
//
// This is a double of the server's behaviour, not the server: the thing it cannot show is the real server's handling of a Google response it has not
// met. `docs/develop/servers/gws.md` ("Finding a document in the company Drive") says what only a live run proves.
import { randomUUID } from "node:crypto";
import { FOLDER, textLayerOf } from "./drive-fake.mjs";

// `gdrive/drive_helpers.py` DRIVE_QUERY_PATTERNS: a query that matches none of these is wrapped as free text.
const TRASHED_CLAUSE = /\btrashed\s*!?=\s*(true|false)\b/i;
const QUERY_PATTERNS = [
  /\b\w+\s*(=|!=|>|<)\s*['"].*?['"]/i,
  /\b\w+\s*(=|!=|>|<)\s*\d+/i,
  /\bcontains\b/i,
  /\bin\s+parents\b/i,
  /\bhas\s*\{/i,
  TRASHED_CLAUSE,
  /\bstarred\s*=\s*(true|false)\b/i,
  /['"][^'"]+['"]\s+in\s+parents/i,
  /\bfullText\s+contains\b/i,
  /\bname\s*(=|contains)\b/i,
  /\bmimeType\s*(=|!=)\b/i,
];
const LITERAL = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;

/** Whether the server sends `query` to Drive as written (true) or wraps it as `fullText contains '<query>'` (false). */
export const isStructuredQuery = (query) => QUERY_PATTERNS.some((pattern) => pattern.test(query));

const FILE_TYPES = { folder: FOLDER, document: "application/vnd.google-apps.document", doc: "application/vnd.google-apps.document", spreadsheet: "application/vnd.google-apps.spreadsheet", sheet: "application/vnd.google-apps.spreadsheet", pdf: "application/pdf" };
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/tiff", "image/svg+xml"]);

/**
 * @param {{ baseUrl: string, email: string, linkOrigin?: string, newId?: () => string }} config `email` is the person the connector is signed in as: the fake reads it from the bearer.
 *   `linkOrigin` is the origin the server writes into a download link: a hosted account's loopback one (the default), or the installation's public address for the per-person `gws`
 *   (`WORKSPACE_EXTERNAL_URL`, `https://<tenant domain>`); `newId` makes the id the file is kept under (a test that scripts the answer passes a fixed one).
 */
export function createDriveTools({ baseUrl, email, linkOrigin = "http://localhost:8771", newId = randomUUID }) {
  const attachments = new Map();
  const api = async (path, params = {}, raw = false) => {
    const url = new URL(`${baseUrl}/drive/v3/${path}`);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const res = await fetch(url, { headers: { authorization: `Bearer fake-token-of-${email}` } });
    if (!res.ok) throw Object.assign(new Error(`HttpError ${res.status}: ${(await res.json()).error.message}`), { status: res.status });
    return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
  };
  // `build_drive_list_params`: the corpus follows the drive id unless one is named.
  const listParams = ({ query, pageSize, driveId, includeAll = true, corpora, pageToken, detailed = true, orderBy }) => ({
    q: query,
    pageSize,
    fields: detailed ? "nextPageToken, files(id, name, mimeType, webViewLink, iconLink, modifiedTime, createdTime, size, driveId)" : "nextPageToken, files(id, name, mimeType)",
    supportsAllDrives: true,
    includeItemsFromAllDrives: includeAll,
    pageToken,
    orderBy: orderBy?.trim() || undefined,
    ...(driveId ? { driveId, corpora: corpora ?? "drive" } : corpora ? { corpora } : {}),
  });
  // The line of a hit as the server writes it, minus the fields the fake does not model (last editor, anyone-with-link); `Drive ID` is the folder listing's.
  const format = (files, next, detailed, withDriveId = false) => [
    ...files.map((f) =>
      detailed
        ? `- Name: "${f.name}" (ID: ${f.id}, Type: ${f.mimeType}${f.size ? `, Size: ${f.size}` : ""}${f.createdTime ? `, Created: ${f.createdTime}` : ""}, Modified: ${f.modifiedTime ?? "N/A"}${withDriveId && f.driveId ? `, Drive ID: ${f.driveId}` : ""}) Link: ${f.webViewLink ?? "#"}`
        : `- Name: "${f.name}" (ID: ${f.id}, Type: ${f.mimeType})`,
    ),
    ...(next ? [`nextPageToken: ${next}`] : []),
  ];

  return {
    attachments,

    /** `search_drive_files` */
    async search_drive_files({ query, page_size = 10, page_token, drive_id, include_items_from_all_drives = true, corpora, file_type, detailed = true, order_by, include_trashed = false }) {
      let q = isStructuredQuery(query) ? query : `fullText contains '${query.replace(/'/g, "\\'")}'`;
      if (!include_trashed && !TRASHED_CLAUSE.test(q.replace(LITERAL, "''"))) q = `(${q}) and trashed=false`;
      if (file_type !== undefined) q = `(${q}) and mimeType = '${FILE_TYPES[file_type] ?? file_type}'`;
      const result = await api("files", listParams({ query: q, pageSize: page_size, driveId: drive_id, includeAll: include_items_from_all_drives, corpora, pageToken: page_token, detailed, orderBy: order_by }));
      if (result.files.length === 0) return `No files found for '${query}'.`;
      return [`Found ${result.files.length} files for ${email} matching '${query}':`, ...format(result.files, result.nextPageToken, detailed)].join("\n");
    },

    /** `list_drive_items`, the folder listing (not the shared-drive list: `list_shared_drives`). */
    async list_drive_items({ folder_id = "root", page_size = 100, page_token, drive_id, include_items_from_all_drives = true, corpora, file_type, detailed = true, order_by }) {
      if (folder_id !== "root") {
        // `resolve_folder_id`: the id must name a folder.
        const meta = await api(`files/${folder_id}`, { fields: "id, mimeType", supportsAllDrives: true });
        if (meta.mimeType !== FOLDER) throw new Error(`Resolved ID '${folder_id}' (from '${folder_id}') is not a folder; mimeType=${meta.mimeType}.`);
      }
      let q = `'${folder_id}' in parents and trashed=false`;
      if (file_type !== undefined) q = `(${q}) and mimeType = '${FILE_TYPES[file_type] ?? file_type}'`;
      const result = await api("files", listParams({ query: q, pageSize: page_size, driveId: drive_id, includeAll: include_items_from_all_drives, corpora, pageToken: page_token, detailed, orderBy: order_by }));
      if (result.files.length === 0) return `No items found in folder '${folder_id}'.`;
      return [`Found ${result.files.length} items in folder '${folder_id}' for ${email}:`, ...format(result.files, result.nextPageToken, detailed, true)].join("\n");
    },

    /** `list_drive_items` with `resource_type: "shared_drives"`. */
    async list_shared_drives({ query } = {}) {
      const { drives } = await api("drives", { q: query });
      return drives.length === 0
        ? `No shared drives found for ${email}.`
        : [`Found ${drives.length} shared drives for ${email}:`, ...drives.map((d) => `- Name: "${d.name}" (ID: ${d.id}, Created: ${d.createdTime ?? "N/A"}) Capabilities: none; Restrictions: none`)].join("\n");
    },

    /** `get_drive_file_content`: text for a Google Doc and a PDF with a text layer, a hint for a PDF without one, base64 for an image. */
    async get_drive_file_content({ file_id }) {
      const meta = await api(`files/${file_id}`, { fields: "id, name, mimeType, webViewLink, size", supportsAllDrives: true });
      let body;
      if (meta.mimeType === "application/vnd.google-apps.document") body = (await api(`files/${file_id}/export`, { mimeType: "text/plain" }, true)).toString("utf8");
      else {
        const bytes = await api(`files/${file_id}`, { alt: "media", supportsAllDrives: true }, true);
        if (meta.mimeType === "application/pdf") {
          body = textLayerOf(bytes) ?? `[Could not extract text from PDF (${bytes.length} bytes) - the file may be scanned/image-only. Use get_drive_file_download_url to get a direct download link instead.]`;
        } else if (IMAGE_TYPES.has(meta.mimeType)) body = `[base64_image:${meta.mimeType}]${bytes.toString("base64")}`;
        else body = bytes.toString("utf8");
      }
      return `File: "${meta.name}" (ID: ${meta.id}, Type: ${meta.mimeType})\nLink: ${meta.webViewLink ?? "#"}\n\n--- CONTENT ---\n${body}`;
    },

    /** `get_drive_file_download_url` in HTTP mode: the file is kept under an unguessable id and the answer carries a link to it. */
    async get_drive_file_download_url({ file_id }) {
      const meta = await api(`files/${file_id}`, { fields: "id, name, mimeType, webViewLink", supportsAllDrives: true });
      const bytes = await api(`files/${file_id}`, { alt: "media", supportsAllDrives: true }, true);
      const id = newId();
      attachments.set(id, { name: meta.name, mimeType: meta.mimeType, bytes });
      return ["File downloaded successfully!", `File: ${meta.name}`, `File ID: ${meta.id}`, `Size: ${(bytes.length / 1024).toFixed(1)} KB (${bytes.length} bytes)`, `MIME Type: ${meta.mimeType}`, `\n📎 Download URL: ${linkOrigin}/attachments/${id}`, "\nThe file will expire after 1 hour."].join("\n");
    },
  };
}

/** The ids and names of the hits of a `search_drive_files` or `list_drive_items` answer. */
export function hitsOf(text) {
  return [...text.matchAll(/^- Name: "(.*)" \(ID: (\S+), Type: ([^,)]+)/gm)].map((m) => ({ name: m[1], id: m[2], type: m[3] }));
}

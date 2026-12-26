// The media type of a workspace file, from its extension: what a tool that takes a file's bytes also wants to be told (`fileRefs` of the
// tenant file, docs/develop/servers/workspace.md). Small on purpose: an extension this table does not know is `application/octet-stream`.
const TYPES = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

export const FALLBACK_TYPE = "application/octet-stream";

/** @param {string} name a file name or path */
export function typeOfName(name) {
  const base = String(name).split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return (dot > 0 && Object.hasOwn(TYPES, base.slice(dot + 1).toLowerCase()) ? TYPES[base.slice(dot + 1).toLowerCase()] : null) ?? FALLBACK_TYPE;
}

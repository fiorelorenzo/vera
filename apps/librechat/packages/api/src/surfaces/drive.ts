/**
 * A Google Drive file by reference (LOR-1585): what a preview shows of it, read as the signed-in person with the read tools of their
 * own Google server. The tools answer in words, so each is read by the lines they write (`google_workspace_mcp` 1.28). A file the
 * person cannot open, or an answer not in that shape, is nothing: the preview says "not found".
 *
 * The thumbnail is read apart, when the drawn card asks for it, with the one tool Vera adds to that server
 * (`sidecars/gws/thumbnail.py`): the bytes come back to the head, so no Google address reaches the browser.
 */
import type { SurfaceRef } from 'librechat-data-provider';
import { surfaceImageOf, SURFACE_IMAGE_MAX_BYTES } from './image';
import type { SurfaceImage } from './image';

/** One read of the Google server, as the person; its text, or null when the call fails or may not run without asking. */
export type DriveCall = (tool: string, args: Record<string, unknown>) => Promise<string | null>;

export interface DriveFile extends Record<string, unknown> {
  name: string;
  mimeType: string;
  owner?: string;
  modified?: string;
  size?: number;
  /** Only an address of Drive or Docs. */
  url?: string;
  /** A spreadsheet's first rows of its first tab. */
  table?: { tab: string; rows: string[][] };
  /** A document's headings. */
  outline?: Array<{ level: number; text: string }>;
}

export const DRIVE_ROWS = 20;
export const DRIVE_COLUMNS = 12;
const OUTLINE_LEVELS = 3;
const OUTLINE_HEADINGS = 20;
const CELL_CHARS = 200;

const GOOGLE_HOSTS: ReadonlySet<string> = new Set(['drive.google.com', 'docs.google.com']);
const SHEET = 'application/vnd.google-apps.spreadsheet';
const DOC = 'application/vnd.google-apps.document';
const FOLDER = 'application/vnd.google-apps.folder';

export const DRIVE_THUMBNAIL_TOOL = 'get_drive_file_thumbnail';
const THUMBNAIL_PREFIX = 'Thumbnail: ';
/** The longest answer a picture within the cap can be: four base64 characters for every three bytes. */
const MAX_THUMBNAIL_CHARS = THUMBNAIL_PREFIX.length + Math.ceil(SURFACE_IMAGE_MAX_BYTES / 3) * 4;

function googleUrl(value: string | undefined): string | undefined {
  if (value == null) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && GOOGLE_HOSTS.has(url.hostname) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const field = (text: string, label: string): string | undefined => {
  const value = new RegExp(`^\\s*${label}: (.+)$`, 'm').exec(text)?.[1]?.trim();
  return value === 'N/A' || value === 'None available' ? undefined : value;
};

/** The metadata `get_drive_file_permissions` writes. */
export function readFileMetadata(text: string): DriveFile | null {
  const name = field(text, 'File');
  const mimeType = field(text, 'Type');
  if (name == null || mimeType == null) {
    return null;
  }
  const size = Number.parseInt(field(text, 'Size') ?? '', 10);
  const owner = field(text, 'Owners');
  const modified = field(text, 'Modified');
  /** The last one: the answer's own link closes it, and a name with a line break cannot come after. */
  const links = [...text.matchAll(/^\s*View Link: (\S+)\s*$/gm)];
  const url = googleUrl(links[links.length - 1]?.[1]);
  return {
    name,
    mimeType,
    ...(owner != null && { owner }),
    ...(modified != null && { modified }),
    ...(Number.isFinite(size) && { size }),
    ...(url != null && { url }),
  };
}

/** The strings of one Python list as `repr` writes it: `['a', "it's", '']`. */
function pythonStrings(list: string): string[] {
  const cells: string[] = [];
  const string = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g;
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '' };
  for (const match of list.matchAll(string)) {
    const body = match[1] ?? match[2] ?? '';
    cells.push(
      body.replace(
        /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8})|(.))/g,
        (all, x?: string, u?: string, wide?: string, char?: string) => {
          if (char != null) {
            return escapes[char] ?? char;
          }
          const point = Number.parseInt(x ?? u ?? wide ?? '', 16);
          return point <= 0x10ffff ? String.fromCodePoint(point) : all;
        },
      ),
    );
  }
  return cells;
}

/** The `Row  1: [...]` lines of `read_sheet_values`, capped. */
export function readRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const match of text.matchAll(/^Row\s+\d+: (\[.*\])$/gm)) {
    rows.push(
      pythonStrings(match[1])
        .slice(0, DRIVE_COLUMNS)
        .map((cell) => cell.slice(0, CELL_CHARS)),
    );
    if (rows.length === DRIVE_ROWS) {
      break;
    }
  }
  return rows;
}

/** The first tab `get_spreadsheet_info` lists. */
export const readFirstTab = (text: string): string | undefined =>
  /^\s*- "(.*)" \(ID: \d+\)/m.exec(text)?.[1];

/** The headings of the Markdown `get_doc_as_markdown` writes, the first levels only. */
export function readOutline(markdown: string): Array<{ level: number; text: string }> {
  const outline: Array<{ level: number; text: string }> = [];
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    const heading = fenced ? null : /^(#{1,6}) +(.+?)\s*$/.exec(line);
    if (heading != null && heading[1].length <= OUTLINE_LEVELS) {
      outline.push({ level: heading[1].length, text: heading[2].slice(0, CELL_CHARS) });
      if (outline.length === OUTLINE_HEADINGS) {
        break;
      }
    }
  }
  return outline;
}

/** The picture the thumbnail tool wrote, under the caps of a surface's picture; anything else, "No thumbnail" included, is none. */
export function readThumbnail(text: string): SurfaceImage | null {
  return text.startsWith(THUMBNAIL_PREFIX) && text.length <= MAX_THUMBNAIL_CHARS
    ? surfaceImageOf(Buffer.from(text.slice(THUMBNAIL_PREFIX.length), 'base64'))
    : null;
}

/**
 * After a drawing's reads: what is left of its budget of extra calls goes to pictures, one for each Drive file that can have one. The
 * card asks for each after it is drawn, so no picture delays it.
 */
export function offerThumbnails(
  drawing: { extra: number },
  refs: readonly SurfaceRef[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  for (const { kind, target } of refs) {
    const file = values[target] as DriveFile | undefined;
    if (kind === 'drive' && file != null && file.mimeType !== FOLDER && drawing.extra-- > 0) {
      /** A copy: the reader holds the file itself for the next drawing, which has a budget of its own. */
      values[target] = { ...file, thumbnail: true };
    }
  }
  return values;
}

export async function readDriveFile(fileId: string, call: DriveCall): Promise<DriveFile | null> {
  const described = await call('get_drive_file_permissions', { file_id: fileId });
  const file = described == null ? null : readFileMetadata(described);
  if (file == null) {
    return null;
  }
  if (file.mimeType === SHEET) {
    const info = await call('get_spreadsheet_info', { spreadsheet_id: fileId });
    const tab = info == null ? undefined : readFirstTab(info);
    if (tab != null) {
      const range = `'${tab.replace(/'/g, "''")}'!A1:L${DRIVE_ROWS}`;
      const read = await call('read_sheet_values', { spreadsheet_id: fileId, range_name: range });
      const rows = read == null ? [] : readRows(read);
      if (rows.length > 0) {
        file.table = { tab, rows };
      }
    }
  }
  if (file.mimeType === DOC) {
    const markdown = await call('get_doc_as_markdown', {
      document_id: fileId,
      include_comments: false,
    });
    const outline = markdown == null ? [] : readOutline(markdown);
    if (outline.length > 0) {
      file.outline = outline;
    }
  }
  return file;
}

/** A surface may name 16 files: each is described, and only so many calls beyond that fetch rows and headings. */
export const DRIVE_EXTRA_CALLS = 8;
const CACHE_MS = 60_000;
const CACHE_FILES = 500;

/**
 * One head's reader of Drive files: what a person was answered is held for a minute, so drawing the same card again asks Google
 * nothing. A file that was not found, or was cut short by the drawing's budget, is asked again.
 */
export function createDriveReader(now: () => number = Date.now) {
  const held = new Map<string, { until: number; file: DriveFile }>();
  /** `drawing` is shared by the references of one surface. */
  return async function read(
    drawing: { extra: number },
    key: string,
    fileId: string,
    call: DriveCall,
  ): Promise<DriveFile | null> {
    const cached = held.get(key);
    if (cached != null && cached.until > now()) {
      return cached.file;
    }
    held.delete(key);
    let cut = false;
    const file = await readDriveFile(fileId, async (tool, args) => {
      if (tool !== 'get_drive_file_permissions' && drawing.extra-- <= 0) {
        cut = true;
        return null;
      }
      return call(tool, args);
    });
    if (file != null && !cut) {
      held.set(key, { until: now() + CACHE_MS, file });
      if (held.size > CACHE_FILES) {
        held.delete(held.keys().next().value ?? key);
      }
    }
    return file;
  };
}

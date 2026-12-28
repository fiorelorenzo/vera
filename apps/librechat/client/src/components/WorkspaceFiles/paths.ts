import type { WorkspaceEntry } from './types';

/** Paths of the Files page: relative to the workspace, `/` between names, the first name a voice's folder. */

export const nameOf = (path: string): string => path.split('/').pop() ?? '';

export const parentOf = (path: string): string => path.split('/').slice(0, -1).join('/');

export const joinPath = (folder: string, name: string): string =>
  folder === '' ? name : `${folder}/${name}`;

/** `path` as a person reads it: the first name, an agent's folder, by what `agentName` calls that agent. Never a path to ask for. */
export function shownPath(path: string, agentName: (id: string) => string): string {
  const [top, ...rest] = path.split('/');
  return top === '' ? path : [agentName(top), ...rest].join('/');
}

/** Whether `path` is `folder` or inside it. */
export const isInside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}/`);

/** Folders first, then files, each by name as a person reads it (numbers by value). The service lists by code point. */
export function sortEntries(entries: WorkspaceEntry[]): WorkspaceEntry[] {
  return [...entries].sort((a, b) => {
    if ((a.type === 'folder') !== (b.type === 'folder')) {
      return a.type === 'folder' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/** The words after the last dot, lower case; empty when the name has none or only a leading dot. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const TEXT = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'xml',
  'html',
  'htm',
  'yaml',
  'yml',
  'toml',
  'ini',
  'log',
  'sql',
  'sh',
  'py',
  'js',
  'mjs',
  'ts',
  'tsx',
  'jsx',
  'css',
  'svg',
]);
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

export type PreviewKind = 'text' | 'image' | 'pdf' | 'none';

/** How many bytes a preview is drawn from: a text is read whole, so it is held to a megabyte; a picture or a PDF to the cap of a file the head serves. */
export const PREVIEW_LIMIT: Record<Exclude<PreviewKind, 'none'>, number> = {
  text: 1024 * 1024,
  image: 15 * 1000 * 1000,
  pdf: 25 * 1024 * 1024,
};

/** What a file can be previewed as, from its name: a vector picture is text here (it is never drawn as a picture), anything unknown has no preview. */
export function previewKindOf(name: string): PreviewKind {
  const extension = extensionOf(name);
  if (extension === 'pdf') {
    return 'pdf';
  }
  if (IMAGE.has(extension)) {
    return 'image';
  }
  return TEXT.has(extension) ? 'text' : 'none';
}

/** The media type a blob of an image or a PDF is made with: the head serves it as bytes, the page says what they are. */
export function blobTypeOf(name: string): string {
  const extension = extensionOf(name);
  if (extension === 'pdf') {
    return 'application/pdf';
  }
  return extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : `image/${extension}`;
}

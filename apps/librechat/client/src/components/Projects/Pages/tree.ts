import type { ProjectPageEntry } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';

/** The pages of the frame, in the order the tree lists them. */
const FRAME_PAGES: Record<string, TranslationKeys> = {
  'brief.md': 'com_ui_project_page_brief',
  'status.md': 'com_ui_project_page_status',
  'people.md': 'com_ui_project_page_people',
  'decisions.md': 'com_ui_project_page_decisions',
  'glossary.md': 'com_ui_project_page_glossary',
};
const FRAME_ORDER = Object.keys(FRAME_PAGES);

export const isTextPage = (path: string): boolean => /\.(md|txt)$/i.test(path);

export type PageGroup = {
  label: TranslationKeys;
  entries: ProjectPageEntry[];
};

const byPath = (a: ProjectPageEntry, b: ProjectPageEntry) => a.path.localeCompare(b.path);
const rank = (path: string) => {
  const at = FRAME_ORDER.indexOf(path);
  return at === -1 ? FRAME_ORDER.length : at;
};

/** The tree: the frame's pages and other top-level ones, notes newest first, drafts, documents, anything else. */
export function groupPages(pages: readonly ProjectPageEntry[]): PageGroup[] {
  const top: ProjectPageEntry[] = [];
  const notes: ProjectPageEntry[] = [];
  const drafts: ProjectPageEntry[] = [];
  const documents: ProjectPageEntry[] = [];
  const other: ProjectPageEntry[] = [];
  for (const page of pages) {
    if (!isTextPage(page.path) || page.path.startsWith('documents/')) {
      documents.push(page);
    } else if (page.path.startsWith('notes/')) {
      notes.push(page);
    } else if (page.path.startsWith('drafts/')) {
      drafts.push(page);
    } else if (page.path.includes('/')) {
      other.push(page);
    } else {
      top.push(page);
    }
  }
  const groups: PageGroup[] = [
    {
      label: 'com_ui_project_pages',
      entries: top.sort((a, b) => rank(a.path) - rank(b.path) || byPath(a, b)),
    },
    { label: 'com_ui_project_notes', entries: notes.sort((a, b) => byPath(b, a)) },
    { label: 'com_ui_project_drafts', entries: drafts.sort(byPath) },
    { label: 'com_ui_project_documents', entries: documents.sort(byPath) },
    { label: 'com_ui_project_other_pages', entries: other.sort(byPath) },
  ];
  return groups.filter((group) => group.entries.length > 0);
}

/** What a page is called: the frame's names, a note's day and title, else the file's name. */
export function pageTitle(path: string, localize: (key: TranslationKeys) => string): string {
  const known = FRAME_PAGES[path];
  if (known) {
    return localize(known);
  }
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.(md|txt)$/i, '');
  const note = /^(\d{4})-(\d{2})-(\d{2})-(.+)$/.exec(name);
  return note ? `${note[3]}/${note[2]} · ${note[4].replace(/-/g, ' ')}` : name;
}

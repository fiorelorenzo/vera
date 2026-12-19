import { blobTypeOf, crumbsOf, joinPath, nameOf, parentOf, previewKindOf } from '../paths';
import { prefixesOf } from '../FolderTree';
import { cleanSubfolder } from '../MoveDialog';
import { sortEntries } from '../FileList';
import type { WorkspaceEntry } from '../types';

describe('the paths of the Files page', () => {
  it('names a path’s parts and joins them back, from the top or from a folder', () => {
    expect(nameOf('elia/reports/q3.txt')).toBe('q3.txt');
    expect(parentOf('elia/reports/q3.txt')).toBe('elia/reports');
    expect(parentOf('elia')).toBe('');
    expect(joinPath('', 'elia')).toBe('elia');
    expect(joinPath('elia/reports', 'q3.txt')).toBe('elia/reports/q3.txt');
  });

  it('draws the way down to a folder, each step with the path that opens it', () => {
    expect(crumbsOf('')).toEqual([]);
    expect(crumbsOf('elia/reports/2026')).toEqual([
      { name: 'elia', path: 'elia' },
      { name: 'reports', path: 'elia/reports' },
      { name: '2026', path: 'elia/reports/2026' },
    ]);
    expect(prefixesOf('elia/reports')).toEqual(['elia', 'elia/reports']);
    expect(prefixesOf('')).toEqual([]);
  });
});

describe('what a file is previewed as', () => {
  it.each([
    ['notes.txt', 'text'],
    ['README.MD', 'text'],
    ['data.json', 'text'],
    ['logo.svg', 'text'],
    ['photo.JPG', 'image'],
    ['shot.webp', 'image'],
    ['Fattura Wix.pdf', 'pdf'],
    ['archive.zip', 'none'],
    ['noextension', 'none'],
    ['.gitignore', 'none'],
  ])('%s is %s', (name, kind) => {
    expect(previewKindOf(name)).toBe(kind);
  });

  it('makes a picture or a PDF blob with the type its name says', () => {
    expect(blobTypeOf('a.pdf')).toBe('application/pdf');
    expect(blobTypeOf('a.jpg')).toBe('image/jpeg');
    expect(blobTypeOf('a.png')).toBe('image/png');
  });
});

describe('the subfolder a move is given', () => {
  it('cleans it into names, and refuses a step out, a backslash or a control character', () => {
    expect(cleanSubfolder('')).toEqual([]);
    expect(cleanSubfolder(' reports // 2026/./q3 ')).toEqual(['reports', '2026', 'q3']);
    for (const bad of ['..', 'a/../b', 'a\\b', 'a\u0000b', 'x'.repeat(201), 'a/b/c/d/e/f/g']) {
      expect([bad.slice(0, 12), cleanSubfolder(bad)]).toEqual([bad.slice(0, 12), null]);
    }
  });
});

describe('the order of a folder', () => {
  const entry = (name: string, type: WorkspaceEntry['type']): WorkspaceEntry => ({
    name,
    type,
    size: 0,
    modifiedAt: null,
  });

  it('puts folders first and reads numbers by value, not by character', () => {
    const sorted = sortEntries([
      entry('b.txt', 'file'),
      entry('page 10', 'file'),
      entry('Zeta', 'folder'),
      entry('page 2', 'file'),
      entry('alpha', 'folder'),
    ]);
    expect(sorted.map((e) => e.name)).toEqual(['alpha', 'Zeta', 'b.txt', 'page 2', 'page 10']);
  });

  it('does not reorder what it was given', () => {
    const given = [entry('b', 'file'), entry('a', 'file')];
    sortEntries(given);
    expect(given.map((e) => e.name)).toEqual(['b', 'a']);
  });
});

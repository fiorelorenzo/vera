/**
 * TENANT-ONLY. A person in several roles has one `user.role` and the rest in `extraRoles`, so a place that reads `role` alone or
 * asks for one role's document can leave the others out. Every `.role` read in the head, under whatever name the person goes by,
 * and every such call is listed in `config/role-reads.js` with why that is right there; a new one, or one more in a listed file,
 * fails here until it is judged.
 */
const { readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { REASONS, ROLE_READS } = require('../../../../config/role-reads');

const FORK = resolve(__dirname, '../../../..');

/** Every source file under `dir`, tests, fixtures and built output aside. */
function sources(dir) {
  const skip =
    /node_modules|^dist$|__tests__|__mocks__|^test$|[.-](spec|test|fixture|helper)\.[cm]?[jt]s$|\.d\.ts$|^harness\.ts$/;
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skip.test(entry.name)) {
      return [];
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return /\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
  });
}

/**
 * `.role` of anything but a message (or an author of one), or `role` taken out of anything but one: a person is read under many
 * names (`person`, `who`, `caller`), so the names left out are the ones that are never a person.
 */
const READS =
  /(?:\b(?!(?:\w*[Mm]essage\w*|msg|delta|choice|additional_kwargs|author)\b)[A-Za-z_$][\w$]*|\))(?:\?\.|!\.|\.)role\b|\{[^{}()]*\brole\b[^{}()]*\}\s*=\s*(?:await\s+)?(?![\w$.?]*(?:[Mm]essage|msg)\b)[\w$][\w$.?]*/g;
const DOCUMENTS = /\b(?:getRoleByName|getRole)\s*\(/g;

/** A name in a comment is no read. */
const code = (file) =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<![:'"`\\])\/\/.*$/gm, '');

it('names why for every read of one role and every role document, and counts them', () => {
  const found = {};
  for (const dir of ['api', 'packages/api/src', 'packages/data-schemas/src']) {
    for (const file of sources(join(FORK, dir))) {
      const text = code(file);
      const reads = text.match(READS)?.length ?? 0;
      const documents = text.match(DOCUMENTS)?.length ?? 0;
      if (reads + documents > 0) {
        found[file.slice(FORK.length + 1)] = [reads, documents];
      }
    }
  }
  const listed = Object.fromEntries(
    Object.entries(ROLE_READS).map(([file, [, reads, documents]]) => [file, [reads, documents]]),
  );
  /* A file or a count that differs: judge the new read, then say why in `config/role-reads.js`. */
  expect(found).toEqual(listed);
});

it('gives a reason it knows, and one that fits for a role document', () => {
  for (const [file, [reasons, , documents]] of Object.entries(ROLE_READS)) {
    expect([file, reasons.filter((reason) => !REASONS[reason])]).toEqual([file, []]);
    if (documents > 0) {
      const fits = reasons.some((reason) => ['sum', 'by-name', 'untenanted'].includes(reason));
      expect([file, fits]).toEqual([file, true]);
    }
  }
});

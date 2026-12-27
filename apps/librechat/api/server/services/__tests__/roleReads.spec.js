/**
 * TENANT-ONLY. A person in several roles has one `user.role` and the rest in `extraRoles`, so a place that reads `role` alone or
 * asks for one role's document can leave the others out. Every such place in the head is listed in `config/role-reads.js` with
 * why that is right there; a new one, or one more in a listed file, fails here until it is judged.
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

/** `.role` of a value named for a person, or `role` taken out of a user. A message's role is not one. */
const READS =
  /(?:\b[A-Za-z_$]*(?:[Uu]ser|[Aa]ctor|[Vv]iewer|[Aa]ccount|[Oo]wner|[Pp]rincipal|[Rr]equester|[Mm]ember|[Ss]ubject|[Ff]ound|[Cc]aller|[Tt]arget|[Ii]dentity)[A-Za-z_$]*(?:\?\.|\.)role\b)|\{[^{}()]*\brole\b[^{}()]*\}\s*=\s*(?:await\s+)?(?:req\.)?[A-Za-z]*[Uu]ser\b/g;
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

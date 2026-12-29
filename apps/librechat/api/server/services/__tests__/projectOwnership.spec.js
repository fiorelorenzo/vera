/**
 * TENANT-ONLY. Every query of chat projects, by file and function, with what it does with a record a team owns. A project is
 * its `user`'s only until `teamId` is set (`tenant/projectRole.ts`), so a new query by `user` that does not say so would hand
 * the record back to the person it came from, or take it with them. A new or moved query fails here until it is judged.
 */
const fs = require('fs');
const path = require('path');

const FORK = path.resolve(__dirname, '../../../..');
const ROOT = path.resolve(FORK, '../..');
const SOURCES = [
  path.join(FORK, 'api/server'),
  path.join(FORK, 'api/models'),
  path.join(FORK, 'config'),
  path.join(FORK, 'packages/api/src'),
  path.join(FORK, 'packages/data-schemas/src'),
  path.join(ROOT, 'src'),
];

/** A call on the model, the collection or what stands for them. */
const QUERY =
  /(?:\bChatProject\b\??|modelOf\('ChatProject'\)|models\.ChatProject\??|collection\((?:"|')chatprojects(?:"|')\)|\(await projects\(\)\))\s*(?:\.collection\s*)?\??\.(?:find|findOne|findById|exists|countDocuments|distinct|aggregate|create|insertOne|insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|bulkWrite|findOneAndUpdate|findOneAndDelete|findByIdAndUpdate|findByIdAndDelete)\b|ctx\s*\.models\('ChatProject'\)/g;
/** The function a call stands in: the nearest one opened above it. `said` is its text up to and a little past each call. */
const OPENS =
  /^(?: {0,4})(?:export )?(?:async )?(?:function (\w+)|(?:async )?'?([\w-]+)'?\([^;]*\)? *\{?$|const (\w+) = (?:async )?\()/;
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'return', 'await', 'catch']);

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', '__tests__'].includes(entry.name) ? [] : sources(at);
    }
    return /\.(?:js|mjs|ts)$/.test(entry.name) && !/\.(?:spec|test|fixture|d)\./.test(entry.name)
      ? [at]
      : [];
  });
}

function queries() {
  const found = {};
  for (const file of SOURCES.flatMap(sources)) {
    const text = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''))
      .replace(/(?<![:'"`\\])\/\/.*$/gm, '');
    for (const match of text.matchAll(QUERY)) {
      const above = text.slice(0, match.index).split('\n');
      let name = '';
      let line = above.length - 1;
      for (; line >= 0 && !name; line--) {
        const opened = OPENS.exec(above[line]);
        const candidate = opened?.[1] ?? opened?.[2] ?? opened?.[3];
        name = candidate && !NOT_A_NAME.has(candidate) ? candidate : '';
      }
      const key = `${path.relative(ROOT, file).replace('apps/librechat/', '')}#${name}`;
      const after = text.slice(match.index).split('\n').slice(0, 8);
      found[key] ??= [];
      found[key].push([...above.slice(line + 1), ...after].join('\n'));
    }
  }
  return found;
}

const JUDGED = require('../../../../config/project-queries');

describe('every query of chat projects', () => {
  const found = queries();

  it('is judged, and no judgement is left over', () => {
    const counted = Object.fromEntries(
      Object.entries(JUDGED).map(([key, [, count]]) => [key, count]),
    );
    const counts = Object.fromEntries(
      Object.entries(found).map(([key, said]) => [key, said.length]),
    );
    expect(counts).toEqual(counted);
    for (const [kind] of Object.values(JUDGED)) {
      expect(['role', 'spares', 'record', 'activity', 'marks', 'blocks']).toContain(kind);
    }
  });

  it('says `teamId` wherever it says it spares a team’s record', () => {
    const silent = Object.entries(JUDGED)
      .filter(([, [kind]]) => kind === 'spares')
      .map(([key]) => key)
      .filter((key) => !found[key]?.some((said) => said.includes('teamId')));
    expect(silent).toEqual([]);
  });
});

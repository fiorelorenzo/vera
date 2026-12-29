// The part of the head's database the repositories and the GitHub sign-ins use, in memory, with MongoDB's own meaning of the operators
// they write: equality, `$ne`, `$exists` and `$elemMatch` on arrays, the positional `$` and `$[name]` of an update, upsert, a `find`'s sort
// and a unique index (a second document of one is refused with the database's code 11000).
import { ObjectId } from "mongodb";

const same = (a, b) => {
  if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime();
  return a === b;
};

const clone = (value) => {
  if (value instanceof ObjectId) return new ObjectId(value.toHexString());
  if (value instanceof Date) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, clone(each)]));
  return value;
};

/** Every value `path` names in `doc`, an array met on the way giving each of its elements. */
const valuesAt = (doc, path) =>
  path.split(".").reduce((found, key) => found.flatMap((each) => (Array.isArray(each) ? (/^\d+$/.test(key) ? [each[key]] : each.map((one) => one?.[key])) : [each?.[key]])), [doc]);

const holds = (values, wanted) => {
  if (wanted && typeof wanted === "object" && !(wanted instanceof ObjectId) && !(wanted instanceof Date)) {
    return Object.entries(wanted).every(([op, arg]) => {
      // As the database: a field that is missing equals null.
      if (op === "$ne") return !values.some((value) => (arg === null ? value === undefined || value === null : same(value, arg)));
      if (op === "$in") return values.some((value) => arg.some((one) => same(value, one)));
      if (op === "$lt") return values.some((value) => value < arg);
      if (op === "$exists") return values.some((value) => value !== undefined) === arg;
      if (op === "$elemMatch") return values.some((value) => (Array.isArray(value) ? value : [value]).some((element) => element && matches(element, arg)));
      throw new Error(`mongo fixture: ${op} is not one it knows`);
    });
  }
  // As the database: a field that is missing equals null.
  if (wanted === null) return values.some((value) => value === undefined || value === null);
  return values.some((value) => same(value, wanted));
};

const matches = (doc, filter) => Object.entries(filter).every(([key, wanted]) => (key === "$or" ? wanted.some((one) => matches(doc, one)) : holds(valuesAt(doc, key), wanted)));

/** The index the positional `$` of `array` stands for: the first element the filter's conditions on that array select. */
function position(doc, filter, array) {
  const conditions = Object.entries(filter).filter(([key]) => key === array || key.startsWith(`${array}.`));
  const at = (doc[array] ?? []).findIndex((element) => conditions.every(([key, wanted]) => (key === array ? matches(element, wanted.$elemMatch) : holds(valuesAt(element, key.slice(array.length + 1)), wanted))));
  if (at < 0 || conditions.length === 0) throw new Error(`mongo fixture: no element of ${array} is selected for $`);
  return at;
}

function apply(doc, filter, update, { arrayFilters = [] } = {}) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [path, value] of Object.entries(fields)) {
      if (op === "$push") (doc[path] ??= []).push(clone(value));
      else if (op === "$pull") doc[path] = (doc[path] ?? []).filter((element) => !matches(element, value));
      else {
        const [head, mark, ...rest] = path.split(".");
        const write = (target, key) => {
          if (op === "$set") target[key] = clone(value);
          else delete target[key];
        };
        if (mark === undefined) write(doc, head);
        else {
          const named = /^\$\[(\w+)\]$/.exec(mark);
          const chosen = named
            ? (doc[head] ?? []).flatMap((element, at) => (arrayFilters.every((one) => Object.entries(one).every(([key, wanted]) => holds(valuesAt(element, key.slice(named[1].length + 1)), wanted))) ? [at] : []))
            : [position(doc, filter, head)];
          for (const at of chosen) {
            if (rest.length) write(doc[head][at], rest.join("."));
            else write(doc[head], at);
          }
        }
      }
    }
  }
}

/** `{ data, db }`: `data` is each collection's documents, which a test reads and changes as they would be on disk. */
export function memoryMongo(data = {}) {
  const docs = (name) => (data[name] ??= []);
  const unique = new Map();
  const add = (name, doc) => {
    const clash = (unique.get(name) ?? []).some((keys) => docs(name).some((each) => keys.every((key) => same(each[key], doc[key]))));
    if (clash) throw Object.assign(new Error(`E11000 duplicate key in ${name}`), { code: 11000 });
    docs(name).push(clone(doc));
  };
  const collection = (name) => ({
    createIndex: async (keys, options) => {
      if (options?.unique) unique.set(name, [...(unique.get(name) ?? []), Object.keys(keys)]);
    },
    countDocuments: async (filter) => docs(name).filter((doc) => matches(doc, filter)).length,
    findOne: async (filter) => clone(docs(name).find((doc) => matches(doc, filter)) ?? null),
    find: (filter, { sort } = {}) => {
      const sorted = () => {
        const found = docs(name).filter((doc) => matches(doc, filter));
        for (const [key, way] of Object.entries(sort ?? {}).reverse()) found.sort((a, b) => (a[key] > b[key] ? way : a[key] < b[key] ? -way : 0));
        return found;
      };
      const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => clone(sorted()) };
      return cursor;
    },
    insertOne: async (doc) => add(name, doc),
    updateOne: async (filter, update, options = {}) => {
      const doc = docs(name).find((each) => matches(each, filter));
      if (doc) apply(doc, filter, update, options);
      else if (options.upsert) {
        const made = clone(filter);
        apply(made, filter, update, options);
        add(name, made);
      }
      return { matchedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter, update, options) => {
      const found = docs(name).filter((each) => matches(each, filter));
      for (const doc of found) apply(doc, filter, update, options);
      return { matchedCount: found.length };
    },
    deleteOne: async (filter) => {
      const at = docs(name).findIndex((each) => matches(each, filter));
      if (at >= 0) docs(name).splice(at, 1);
      return { deletedCount: at >= 0 ? 1 : 0 };
    },
    deleteMany: async (filter) => {
      const kept = docs(name).filter((each) => !matches(each, filter));
      const deletedCount = docs(name).length - kept.length;
      data[name] = kept;
      return { deletedCount };
    },
  });
  return { data, db: async () => ({ collection }) };
}

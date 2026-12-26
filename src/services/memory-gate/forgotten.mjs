// What one access of an app outside Vera saved into a person's archive, told by the tag the head puts on each of its memories
// (`access:<16 hex>`), and removing it (docs/develop/outside-doors.md, "Who is in"). Removing invalidates, never deletes, so what was
// removed can be put back: the ids are kept beside the archive's conflict records, and only those are restored.

export const ACCESS_TAG = /^access:[0-9a-f]{16}$/;
const PAGE = 100;
const TYPES = ["world", "experience"];
const REASON = "removed by the person: saved by an app outside Vera whose access they chose to forget";

const listed = (call, tag, type, limit) => call("GET", "/memories/list", { query: { type, tags: tag, tags_match: "all", state: "valid", limit } });

/** `{ saved, removed }`: how many facts of the access are in the archive now, and how many were removed and can be put back. */
export async function remembered({ store, call, bank, tag }) {
  const totals = await Promise.all(TYPES.map(async (type) => (await listed(call, tag, type, 1))?.total ?? 0));
  return { saved: totals[0] + totals[1], removed: store.read(bank).forgotten?.[tag]?.length ?? 0 };
}

/** Invalidates every fact of the access. What Hindsight derived from them it drops by itself. Recorded page by page, so a failure halfway can still be undone. */
export async function forget({ store, call, bank, tag, now = Date.now }) {
  for (const type of TYPES) {
    for (;;) {
      const items = (await listed(call, tag, type, PAGE))?.items ?? [];
      const gone = [];
      try {
        for (const { id } of items) {
          await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "invalidated", reason: REASON }, okStatuses: [404] });
          gone.push(id);
        }
      } finally {
        if (gone.length > 0) {
          store.update(bank, (data) => {
            data.forgotten ??= {};
            data.forgotten[tag] = [...new Set([...(data.forgotten[tag] ?? []), ...gone])];
          }, new Date(now()));
        }
      }
      if (items.length < PAGE) break;
    }
  }
}

/** Puts back what `forget` removed. A memory gone since is skipped; one that could not be put back stays on the list. */
export async function restore({ store, call, bank, tag, now = Date.now }) {
  const ids = store.read(bank).forgotten?.[tag] ?? [];
  const back = new Set();
  try {
    for (const id of ids) {
      await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "valid", reason: "put back by the person" }, okStatuses: [404] });
      back.add(id);
    }
  } finally {
    if (back.size > 0) {
      store.update(bank, (data) => {
        data.forgotten[tag] = data.forgotten[tag].filter((id) => !back.has(id));
        if (data.forgotten[tag].length === 0) delete data.forgotten[tag];
      }, new Date(now()));
    }
  }
}

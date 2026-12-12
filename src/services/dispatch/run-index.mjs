// An index over the runs directory (LOR-711): conversation id -> the runs asked for in it, so the head can read one
// conversation's agents and count them for the sidebar without reading every run file of every person each time.
//
// The run files stay the truth. The index holds each record it has parsed, keyed by the file it came from, and is
// brought up to date by `refresh()`: a directory listing plus one `stat` per file, re-reading only a file whose
// inode, size or modification time changed and dropping a file that is gone. That is what makes it correct across
// processes: a reservation is written by a subprocess under `flock`, a run's end by its supervisor's finish command,
// the reaper's removal by cron, and none of them can tell this process anything. A write made in THIS process calls
// `note()` so its own change is visible before the next refresh.
//
// It decides nothing about whose a run is: the callers apply their ownership rule to what the index returns.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** @param {{ dir: string }} args */
export function createRunIndex({ dir }) {
  /** file name -> { sig, record } */
  const entries = new Map();
  /** conversation id -> file names */
  const byConversation = new Map();

  const sigOf = (st) => `${st.ino}:${st.size}:${st.mtimeMs}`;

  function unlink(file) {
    const prior = entries.get(file);
    if (!prior) return;
    entries.delete(file);
    const cid = prior.record?.conversationId ?? null;
    if (cid === null) return;
    const set = byConversation.get(cid);
    set?.delete(file);
    if (set && !set.size) byConversation.delete(cid);
  }

  function link(file, sig, record) {
    unlink(file);
    entries.set(file, { sig, record });
    const cid = record.conversationId ?? null;
    if (cid === null) return;
    let set = byConversation.get(cid);
    if (!set) byConversation.set(cid, (set = new Set()));
    set.add(file);
  }

  const isRunFile = (name) => name.endsWith(".json") && !name.endsWith(".tmp");

  /** Reads the directory's current state into the index. */
  function refresh() {
    let names;
    try {
      names = readdirSync(dir).filter(isRunFile);
    } catch {
      names = [];
    }
    const present = new Set(names);
    for (const file of [...entries.keys()]) if (!present.has(file)) unlink(file);
    for (const file of names) {
      let st;
      try {
        st = statSync(join(dir, file));
      } catch {
        unlink(file);
        continue;
      }
      const sig = sigOf(st);
      if (entries.get(file)?.sig === sig) continue;
      try {
        const record = JSON.parse(readFileSync(join(dir, file), "utf8"));
        if (record && typeof record === "object") link(file, sig, record);
        else unlink(file);
      } catch {
        // A file that does not parse (a half-written one cannot be here: writes are rename-atomic) is not a run.
        unlink(file);
      }
    }
  }

  return {
    refresh,
    /** Records a write this process just made, so the index shows it before the next refresh. */
    note(file, record) {
      try {
        link(file, sigOf(statSync(join(dir, file))), record);
      } catch {
        // The file is gone already: the next refresh drops it.
      }
    },
    /** The records asked for in conversation `conversationId`. */
    runsOf(conversationId) {
      return [...(byConversation.get(conversationId) ?? [])].map((f) => entries.get(f)?.record).filter(Boolean);
    },
    /** Every record that has a conversation, grouped by it. */
    conversations() {
      return [...byConversation].map(([conversationId, files]) => ({ conversationId, runs: [...files].map((f) => entries.get(f)?.record).filter(Boolean) }));
    },
  };
}

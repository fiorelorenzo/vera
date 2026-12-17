#!/usr/bin/env node
// The primitives the browser layer is built on that hold true of any Chrome DevTools Protocol
// endpoint, regardless of which harness started it: how much memory the box has, and how to
// list, open and close a profile's pages. One caller owns the policy built from them,
// `profile-broker.mjs`, and this file deliberately holds none of its own.
//
// It did, until 2026-09-15. A mutex and a memory refusal were put here: one
// profile at a time, a second request answered with the figure "rather than queuing it into a
// swap storm", state in `~/.local/state/browser-guard/lock.json`. That was the right control
// while the model was the caller, and it is the wrong one now that the mechanism is, which is
// the owner's call from 2026-09-15: profiles off by default, started on demand, queued when the
// box is short, "lasciando meno libertà all'agente possibile". A refusal the model has to read
// and react to is exactly the discretion that was meant to be removed, so the mutex, the lock file and
// `acquireProfile`/`releaseProfile`/`withProfile` are gone rather than left beside the broker
// as a second answer to the same question.
//
// Two measurements from that day also removed the reason the mutex existed at all:
//
//   - one Chrome serves any number of concurrent tasks, because the installed
//     chrome-devtools-mcp 1.9.0 requires an explicit `pageId` on 26 of its 29 tools and four
//     server instances against one browser ran 12 parallel calls with zero cross-talk;
//   - the cost that matters is pages, not profiles, and summing RSS across a Chrome tree
//     over-states it about fourfold: 8 real pages read 2,890 MB of summed RSS and 612 MB of
//     MemAvailable. The old 3.0 GB floor was sized against the summed figure.
//
// What survives unchanged is the reaping contract from then ("close_page is not optional
// hygiene, it is the memory policy"), now enforced by the broker's idle sweep, still against
// Chrome's own CDP HTTP surface.
//
// Naming, starting, stopping a profile and telling whether a human is in one now live in
// `src/browsers`, the only package in this repo allowed to know how; a tenant with no browser
// gets `NotEnabled` (`for-tenant.mjs`) instead.

import { readFileSync } from "node:fs";

// `MemAvailable` (not `MemFree`) is the kernel's own estimate of what can be given to a new
// process without swapping: it already folds in reclaimable cache and buffers the way
// `free -h`'s "available" column does, so it does not need a second accounting layered on top.
// It is also the only honest way to size a floor for Chrome, per the header.
export function readAvailableMemoryGB() {
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  if (!match) throw new Error("/proc/meminfo has no MemAvailable line");
  return Number(match[1]) / 1024 / 1024;
}

// --- pages: CDP's own HTTP surface, no websocket needed for read, open or close -------------

// `headers` carries the `Authorization` a container browser's front wants.
export async function listPages(cdpPort, { headers } = {}) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { headers });
  if (!res.ok) throw new Error(`CDP /json/list on ${cdpPort} answered ${res.status}`);
  const targets = await res.json();
  return targets.filter((t) => t.type === "page");
}

// `prefix` is where the front serves the close: a container browser's front answers `/json/close` only under `/cdp-raw`.
export async function closePage(cdpPort, id, { headers, prefix = "" } = {}) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}${prefix}/json/close/${id}`, { headers });
  if (!res.ok) throw new Error(`CDP ${prefix}/json/close/${id} on ${cdpPort} answered ${res.status}`);
}

// `/json/new` needs PUT, not GET: recent Chrome answers a GET with 405 to stop a plain web
// page from opening arbitrary tabs by linking to the CDP HTTP port.
export async function openPage(cdpPort, url) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${new URLSearchParams({ url })}`, { method: "PUT" });
  if (!res.ok) throw new Error(`CDP /json/new on ${cdpPort} answered ${res.status}`);
  return (await res.json()).id;
}

// `/json/close/<id>` answers "Target is closing" before the target is actually gone, so a
// `/json/list` issued immediately after can still list it (measured: intermittent, not
// always). Poll bounded rather than trust the response, so a caller relying on the return
// value is not racing Chrome's own teardown.
export async function waitForPagesGone(cdpPort, ids) {
  const pending = new Set(ids);
  for (let i = 0; pending.size > 0 && i < 20; i++) {
    const open = new Set((await listPages(cdpPort)).map((p) => p.id));
    for (const id of [...pending]) if (!open.has(id)) pending.delete(id);
    if (pending.size > 0) await new Promise((r) => setTimeout(r, 100));
  }
  return pending.size;
}

// --- CLI, for proving each piece independently ----------------------------------------------

async function main() {
  const [cmd] = process.argv.slice(2);
  switch (cmd) {
    case "mem":
      console.log(JSON.stringify({ availableGB: Number(readAvailableMemoryGB().toFixed(2)) }));
      break;
    default:
      console.error("usage: profile-policy.mjs <mem>");
      console.error("policy (start, queue, reap, idle stop) lives in profile-broker.mjs");
      process.exitCode = 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.stack || e.message);
    process.exitCode = 1;
  });
}

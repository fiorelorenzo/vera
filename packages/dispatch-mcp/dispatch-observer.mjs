// Milestones into the chat, from the run's typed events (LOR-334, moved off the text renderer by
// LOR-607). `dispatch.mjs` hands this module's path to the worker's supervisor, which loads it
// and gives every event it writes to `onEvent` as it writes it: the supervisor is the one process
// that sees the events while they happen, which is the only reason a milestone can be posted in
// the middle of a run.
//
// His call 2026-09-14: ordinary messages at the start, at the milestones and at the end, with the
// full trace living on its own surface rather than in the conversation. The start and the end are
// posted by `dispatch.mjs`; the middle is this.
//
// A milestone is a sentence the WORKER wrote, not a tool call: a `message` event that is not the
// turn's last one (the last is the report, which the finish announcement carries). It is already
// the human-readable unit of progress, and detecting it costs nothing. Tool calls are the wrong
// unit: a run makes hundreds and none of them is news.
//
// Throttled on both axes, because burying the conversation is the failure mode that made this a
// decision rather than an obvious feature: at most one message every 3 minutes and at most 6 per
// run. The interval is overridable so the path can be exercised without waiting three minutes;
// nothing in production sets it.

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tenantDir } from "./tenant-dir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MILESTONE_EVERY_MS = Number(process.env.DISPATCH_MILESTONE_EVERY_MS ?? 180_000);
const MILESTONE_CAP = 6;
/** How long the end of the run waits for pings still translating: a latency guard on the run's
 * finish, not a capability. Past it the ping is dropped and the finish announcement carries the
 * outcome anyway. */
const FLUSH_MS = 8000;

const elapsedSince = (startMs, nowMs) => {
  const s = Math.round((nowMs - startMs) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * @param {{ identifier: string, eventsFile?: string }} args
 * @param {{ say?: Function, translate?: Function, chatTarget?: (id: string) => string | null, userOf?: (id: string) => string | null, now?: () => number, everyMs?: number, cap?: number }} [deps] - injected by tests; the real ones are loaded lazily.
 */
export function create({ identifier }, deps = {}) {
  const now = deps.now ?? Date.now;
  const everyMs = deps.everyMs ?? MILESTONE_EVERY_MS;
  const cap = deps.cap ?? MILESTONE_CAP;
  const startedMs = now();
  let last = startedMs;
  let sent = 0;
  const inFlight = new Set();

  const post = async (body) => {
    try {
      // Lazy, and inside the try: a missing chat or a record that is gone must never break a
      // trace, and this file also loads where no tenant is checked out.
      const say = deps.say ?? (await import(pathToFileURL(join(HERE, "librechat-say.mjs")).href)).sayQuietly;
      const chatTarget = deps.chatTarget ?? (await import(pathToFileURL(join(HERE, "dispatch.mjs")).href)).chatTargetOf;
      // LOR-460: the worker's own narration is never seen by a model, so it is English whatever
      // the tenant's language. Best-effort: any error keeps the English text.
      let text = body;
      try {
        const translated = deps.translate
          ? await deps.translate(body)
          : await (async () => {
              const { loadTenant } = await import("@assistant/core/tenant.mjs");
              const { modelGatewayFor } = await import("@assistant/core/provider-gateway.mjs");
              const tenant = loadTenant(tenantDir());
              const out = await modelGatewayFor(tenant).translate({ text: body, targetLocale: tenant.locale.default });
              return typeof out?.text === "string" ? out.text : body;
            })();
        if (typeof translated === "string") text = translated;
      } catch {
        // text stays the original
      }
      // What a run says on its own behalf goes to the person it is for (LOR-637); null is the owner.
      const userOf = deps.userOf ?? (await import(pathToFileURL(join(HERE, "dispatch.mjs")).href)).runUserOf;
      await say({ text: `**${identifier}** ${text}`, from: identifier, run: identifier, conversationId: chatTarget(identifier), userId: userOf(identifier) });
    } catch {
      // the trace continues either way
    }
  };

  return {
    onEvent(event) {
      if (event.type !== "message" || event.final) return;
      const body = String(event.text ?? "").trim();
      if (!body || sent >= cap || now() - last < everyMs) return;
      last = now();
      sent++;
      // Fire and forget: the run must not wait on the network.
      const ping = post(`after ${elapsedSince(startedMs, now())}: ${body}`);
      inFlight.add(ping);
      void ping.finally(() => inFlight.delete(ping));
    },
    async flush() {
      if (!inFlight.size) return;
      let timer;
      await Promise.race([Promise.allSettled([...inFlight]), new Promise((resolve) => { timer = setTimeout(resolve, FLUSH_MS); })]);
      clearTimeout(timer);
    },
  };
}

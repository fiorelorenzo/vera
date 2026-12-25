// The MCP tool surface over the engine. Confirmation of what was created is read back from the
// stored watch, so the answer never promises a schedule the engine did not accept.
import { CONDITIONS, DEFAULT_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES } from "./watch.mjs";

const ok = (text) => ({ isError: false, text });
const fail = (text) => ({ isError: true, text });
const ID = { type: "string", description: "The watch id from watch_list" };

function summary(w) {
  const rule = w.condition === "change" ? "any change" : w.condition === "contains" ? `contains "${w.value}"` : `a price below ${w.value}`;
  const state = w.status === "paused" ? `paused${w.error ? ` (${w.error})` : ""}` : w.failures > 0 ? `failing (${w.failures} in a row): ${w.error}` : "watching";
  return `${w.id}  ${w.title}\n  ${w.url}\n  alert on ${rule}, every ${w.intervalMinutes} min, ${state}; checked ${w.checks} times${w.lastCheckedAt ? `, last ${w.lastCheckedAt}` : ""}`;
}

/** `authorize(headers)` says who is calling (`{ ok: true, caller }` or `{ ok: false, reason }`): the person is read from the signed identity header and nowhere else. */
export function createTools({ engine, authorize }) {
  const definitions = [
    {
      name: "watch_create",
      description: `Watch a web page and get one phone notification when it changes or meets a condition. condition: "change" (any change of the page text, the first look is only the baseline), "contains" (the text appears; value is the text), "price_below" (a price next to a currency sign or code falls under value, a number). Checks every intervalMinutes (${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}, default ${DEFAULT_INTERVAL_MINUTES}): do not poll faster than the page needs. Every price on the page counts, not only the main one. A condition that stays true alerts once, not on every check.`,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short name shown as the notification's title, up to 30 characters" },
          url: { type: "string", description: "http or https page to read" },
          condition: { type: "string", enum: CONDITIONS },
          value: { type: "string", description: "Text for contains, number for price_below; not used for change" },
          intervalMinutes: { type: "integer", minimum: MIN_INTERVAL_MINUTES, maximum: MAX_INTERVAL_MINUTES },
        },
        required: ["title", "url"],
        additionalProperties: false,
      },
    },
    { name: "watch_list", description: "List every watch with its rule, state, last check and last error.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    { name: "watch_check_now", description: "Check one watch right now instead of waiting for its interval (once a minute per watch at most). Alerts as usual if the condition is met.", inputSchema: { type: "object", properties: { id: ID }, required: ["id"], additionalProperties: false } },
    { name: "watch_pause", description: "Stop checking a watch without deleting it.", inputSchema: { type: "object", properties: { id: ID }, required: ["id"], additionalProperties: false } },
    { name: "watch_resume", description: "Start checking a paused watch again (also clears a pause caused by repeated failures).", inputSchema: { type: "object", properties: { id: ID }, required: ["id"], additionalProperties: false } },
    { name: "watch_delete", description: "Delete a watch for good.", inputSchema: { type: "object", properties: { id: ID }, required: ["id"], additionalProperties: false } },
  ];

  async function call(name, args, ctx) {
    const who = authorize(ctx?.headers ?? {});
    if (!who.ok) return fail(who.reason);
    const caller = who.caller;
    switch (name) {
      case "watch_create": {
        const result = engine.create(args, caller);
        if (!result.ok) return fail(result.error);
        return ok(`Watching.\n${summary(result.watch)}\nThe first check runs within a minute.`);
      }
      case "watch_list": {
        const all = engine.list(caller);
        return ok(all.length ? all.map(summary).join("\n\n") : "No watches.");
      }
      case "watch_check_now": {
        const result = await engine.checkNow(String(args.id ?? ""), caller);
        if (!result.checked) return fail(`not checked: ${result.skipped}`);
        const checked = engine.get(String(args.id), caller);
        return ok(checked ? `Checked.\n${summary(checked)}` : "Checked; the watch was deleted meanwhile.");
      }
      case "watch_pause": {
        const watch = engine.pause(String(args.id ?? ""), caller);
        return watch ? ok(`Paused.\n${summary(watch)}`) : fail("no such watch");
      }
      case "watch_resume": {
        const result = engine.resume(String(args.id ?? ""), caller);
        return result.ok ? ok(`Resumed.\n${summary(result.watch)}`) : fail(result.error);
      }
      case "watch_delete":
        return engine.remove(String(args.id ?? ""), caller) ? ok("Deleted.") : fail("no such watch");
      default:
        return fail(`unknown tool: ${name}`);
    }
  }
  return { definitions, call };
}

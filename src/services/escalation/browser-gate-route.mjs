// The decision behind `POST /browser-gate`, lifted out of `server.mjs` so it can be driven
// without an HTTP listener, a gate broker or a phone.
//
// The shim in front of `chrome-devtools-mcp` posts the facts it has (the tool, its arguments and
// the pages the profile has open); this answers, immediately and never blocking, because an MCP
// client gives up on a call after about two minutes while a person's answer can take hours. A gated
// browser call is asked in the chat, not here: the head's PreToolUse hook
// (`browser-guard/chat-approval-hook.mjs`) calls `preflight` before the tool runs, the head pauses
// the run and shows the question inside the browser card, and the answer comes back through
// `chatDecision` as a ONE-SHOT approval bound to that exact call (`call-binding.mjs`). `decide` is
// the shim's own check and the one that actually holds: a gated call with no such approval is
// refused on the spot, with no question of its own, so a model that skips the hook is still stopped.
//
// Audit-before-act: every decision is written to the decision log before the answer
// leaves, and a row that cannot be written turns the answer into a refusal, whatever it was going
// to be. The initiator and run id come from the shim's own environment (the launcher set them),
// never from the call's arguments.
//
// Everything with a side effect is injected: the classifier, the page list, the push, the clock
// and the log line.
import { clipLine } from "../notify/notifications.mjs";
import { createHash } from "node:crypto";
import { escalationText } from "../../render/chat-strings.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { mountOfProfile } from "../browser-broker/profile-mount.mjs";
import { appPath } from "../../shared/push-path.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { browserAskTag } from "../../shared/push-tags.mjs";
import { callHash, createCallBinding } from "./call-binding.mjs";
import { createDecisionLog } from "./decision-log.mjs";
import { CHALLENGE_SIGNALS } from "../../../guard/challenge-detect.mjs";
import { GATED_TOOLS, isBrowserMount } from "../../../guard/gated-tools.mjs";
import { amountOf, createLabelCache, pageOnPort, targetFor, uidsOf } from "../../../guard/gate-rules.mjs";

const hostOf = (url) => {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.host : null;
  } catch {
    return null;
  }
};


const own = (map, key) => (Object.hasOwn(map, key) ? map[key] : undefined);
const text = (v, max) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

// The shim's account of the element a call acts on, from its own copy of the last snapshot: a stranger on the
// loopback port could post anything, so only the shape the classifier reads is kept, each string capped.
function cleanTarget(t) {
  const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
  const elements = Array.isArray(t?.elements)
    ? t.elements.slice(0, 40).map((e) => (e?.found === true ? { uid: str(e.uid, 40), found: true, role: str(e.role, 40), name: str(e.name, 160), context: str(e.context, 160) } : { uid: str(e?.uid, 40), found: false }))
    : [];
  const page = t?.page && typeof t.page === "object" ? { title: str(t.page.title, 160), url: str(t.page.url, 500) } : null;
  const clean = { elements, page, snapshotted: t?.snapshotted === true };
  if (Array.isArray(t?.buttons)) clean.buttons = t.buttons.slice(0, 300).map((b) => ({ role: str(b?.role, 40), name: str(b?.name, 160), context: str(b?.context, 160) }));
  if (t?.enter && typeof t.enter === "object") {
    clean.enter = { mod: t.enter.mod === true, shift: t.enter.shift === true };
    clean.login = t.login === true;
    clean.focus = t.focus && typeof t.focus === "object" ? { role: str(t.focus.role, 40), name: str(t.focus.name, 160), context: str(t.focus.context, 160) } : null;
  }
  return clean;
}

// The classes whose question may name an amount the page shows in a total line, beside one the element itself shows.
const MONEY_CLASSES = new Set(["purchase", "payoutOrBank", "refund", "moneyActionPage"]);

// What a question is about, for the card that asks it: the element's name, the dialog or form it sits in, and the amount
// shown there. Each is left out when the guard did not read it, never guessed.
function aboutCall(target, cls, texts) {
  const element = target?.elements?.find((e) => e.found);
  const label = element?.name || undefined;
  const context = element?.context || undefined;
  const amount = amountOf({ label, context, texts: MONEY_CLASSES.has(cls) ? texts : [] });
  return { ...(label ? { label } : {}), ...(context ? { context } : {}), ...(amount ? { amount } : {}) };
}

// Where a call acts: the page the profile is on, as the approval key reads it.
function originOf(pages, args) {
  const raw = pages.map((p) => p?.url).find(Boolean) || args;
  const m = String(raw).match(/https?:\/\/[^/"\s]+/i);
  return m ? m[0] : "unknown-origin";
}

// The site a gated call is about, for the card and the push: a navigation names where it is going
// (its host, or the raw target when that is not an http(s) address), every other call the site it acts on.
function hostFor(tool, argObject, origin) {
  const target = tool === "navigate_page" && typeof argObject.url === "string" && argObject.url ? argObject.url : null;
  return target ? hostOf(target) ?? target.slice(0, 80) : hostOf(origin) || "";
}

/**
 * @param {object} deps
 * @param {(f: {tool: string, args: string, target: object}) => {gated: boolean, class: string|null}} deps.classify
 * @param {(f: {tool: string, args: string, target: object}) => string[]} deps.matchedRules - the named rules that match a call
 * @param {{ append: (row: object) => string }} [deps.audit] - the decision log (`decision-log.mjs`); `append` throws when the row was not written
 * @param {ReturnType<typeof createCallBinding>} [deps.binding]
 * @param {(cdpPort: number) => Promise<Array<{id?: string, url: string, title?: string}>>} [deps.listPages] - the pages the profile has open, as the shim reads them (`/json/list`, type `page`)
 * @param {(payload: {from: string, text: string, conversationId: string, url: string, tag: string}) => Promise<unknown>} [deps.push] - one Web Push, routed by presence (`pushToSubscribers`)
 * @param {(tags: string[]) => Promise<unknown>} [deps.close] - closes the push of a question that was answered, on every device (`closeNotifications`)
 * @param {() => string} [deps.locale] - the language the push is written in
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {number} [deps.askMs] - how long an ask is remembered (6 h)
 * @param {number} [deps.replayMs] - how long after its answer a repeated preflight for the same ask still gets the same reply (15 min)
 * @param {number} [deps.dedupeMs] - how long an unanswered ask makes a second tool-use id for the same action wait instead of asking again (2 min); an older one is superseded
 * @param {() => ReturnType<typeof escalationText>} [deps.text] the phrasebook and owner name for the text the voice reads
 * @param {{ hold: (a: {profile: string, key: string, kind: "approval", ttlMs: number}) => Promise<void>, release: (a: {profile: string, key: string}) => Promise<void> }} [deps.holds] - tells the browser broker that a profile has a question open, so its idle stop leaves it up until the question is answered or `askMs` lapses
 * @param {{ profileForPort: (port: number) => Promise<string|null>, recipientOf: (profile: string) => Promise<{ok: boolean, userId?: string, reason?: string}>, raiseHandoff: (a: {profile: string, reason: string, requestedBy: string, userId?: string}) => Promise<{granted: boolean, reason?: string, deadline?: string, outcome?: Promise<unknown>}> }} [deps.challengeDeps]
 */
export function createBrowserGateRoute({
  classify,
  matchedRules,
  audit = createDecisionLog(),
  binding = createCallBinding({
    declineMs: Number(process.env.BROWSER_DECLINE_MS ?? 30 * 60 * 1000),
    approvalMs: Number(process.env.BROWSER_APPROVAL_MS ?? 10 * 60 * 1000),
  }),
  listPages = defaultListPages,
  push = async () => ({ sent: 0 }),
  close = async () => ({ sent: 0 }),
  locale = () => "en",
  log = () => {},
  now = Date.now,
  askMs = Number(process.env.BROWSER_ASK_MS ?? 6 * 60 * 60 * 1000),
  replayMs = 15 * 60 * 1000,
  dedupeMs = Number(process.env.BROWSER_DEDUPE_MS ?? 2 * 60 * 1000),
  challengeDeps = lazyChallengeDeps(),
  holds = { hold: async () => {}, release: async () => {} },
  challengeCooldownMs = Number(process.env.BROWSER_CHALLENGE_COOLDOWN_MS ?? 15 * 60 * 1000),
  // Where each new wall a profile meets is counted, for Settings, Browsers (`challenge-count.mjs`); the server passes the real one.
  challenges = { record: () => true },
  text: textOf = () => escalationText("en"),
  tenant,
}) {
  // Ids this route handed out, so `/outcome` can only extend a decision that exists. Bounded: the
  // oldest fall off, which only costs the outcome row of a call that took that long.
  const issued = new Set();
  const issue = (id) => {
    issued.add(id);
    if (issued.size > 2000) issued.delete(issued.values().next().value);
    return id;
  };

  // The questions put to the chat, by the head's tool-use id: what was asked, for which call and
  // which conversation, and once answered, what the answer was. In memory, like the binding.
  const asks = new Map();
  // Preflights in flight, so two arriving together for one tool-use id ask once.
  const inflight = new Map();
  const live = (e) => e.askedAt + askMs > now() && (e.answeredAt === undefined || e.answeredAt + replayMs > now());
  const remember = (id, entry) => {
    for (const [k, e] of asks) if (!live(e)) asks.delete(k);
    asks.set(id, entry);
    if (asks.size > 2000) asks.delete(asks.keys().next().value);
  };

  // What the shim read of each profile's snapshots (element labels by uid), by debugging port. The shim posts them
  // as it returns a tree to the model (`snapshot` below), so a click is judged here by what it clicks, in `preflight` before
  // the tool runs and in `decide` from the shim's own copy, the same data either way.
  const labelStores = new Map();
  const labelsFor = (port) => {
    let cache = labelStores.get(port);
    if (!cache) {
      cache = createLabelCache();
      labelStores.set(port, cache);
      if (labelStores.size > 16) labelStores.delete(labelStores.keys().next().value);
    }
    return cache;
  };
  // Which tab of the debugging port each page number of a profile's browser server is, as its shim told it.
  const tabs = new WeakMap();

  // The shim's report: a tree it returned (`{cdpPort, snapshot}`, in pieces when it is large, `continued` ones added to the
  // last), or its own start or a repost (`{cdpPort, reset: true}`: a new shim has a new uid counter, so nothing held for the
  // profile from before may be believed).
  function snapshot(payload) {
    const port = Number(payload?.cdpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false };
    if (payload?.reset === true) {
      labelsFor(port).reset();
      tabs.delete(labelsFor(port));
      return { ok: true };
    }
    if (Array.isArray(payload?.tabs)) {
      tabs.set(labelsFor(port), new Map(payload.tabs.slice(-200).filter((t) => Array.isArray(t) && Number.isInteger(t[0]) && typeof t[1] === "string").map(([pageId, id]) => [pageId, id.slice(0, 80)])));
    }
    return { ok: labelsFor(port).add(payload?.snapshot) };
  }

  // Whether the shim's target holds a label, or a snapshot, that this service does not hold for the same profile.
  function labelsMissing(payload) {
    const port = Number(payload?.cdpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    const target = cleanTarget(payload?.target);
    const mine = labelsFor(port);
    return target.elements.some((e) => e.found && !mine.get(e.uid)) || (target.snapshotted && !mine.snapshotted());
  }

  async function decide(payload) {
    const tool = String(payload?.tool ?? "unknown");
    const argObject = payload?.args && typeof payload.args === "object" ? payload.args : {};
    const args = JSON.stringify(argObject).slice(0, 2000);
    const pages = Array.isArray(payload?.pages) ? payload.pages : [];
    const facts = { tool, args, target: cleanTarget(payload?.target) };
    const who = { initiator: payload?.initiator, runId: payload?.runId };

    // One row per decision, before the answer. A throw here means no row exists, so the action
    // does not happen.
    const record = (verdict, cls, note) => {
      try {
        return { id: issue(audit.append({ event: "call", tool, verdict, class: cls, args: argObject, pages, note, ...who })) };
      } catch (err) {
        log(`browser gate: decision log write failed (${err.message}), refusing ${tool}`);
        return {
          failed: {
            gated: true,
            class: "auditUnavailable",
            approved: false,
            reason: textOf().s.auditUnavailable,
          },
        };
      }
    };

    const verdict = classify(facts);
    if (!verdict.gated) {
      const row = record("allowed", null);
      return row.failed ?? { gated: false, approved: true, decisionId: row.id };
    }

    const origin = originOf(pages, args);
    const hash = callHash({ tool, args: argObject, origin, exact: true });
    const declined = binding.declined(callHash({ tool, args: argObject, origin }));
    if (declined) {
      log(`browser gate: ${tool} refused, the same action (${hash.slice(0, 8)}) was declined`);
      const row = record("refused", verdict.class, "same hash as a declined action");
      if (row.failed) return row.failed;
      return {
        gated: true,
        class: verdict.class,
        approved: false,
        declined: true,
        reason: textOf().s.declined(textOf().who),
      };
    }

    // The only yes there is: his answer in the chat to this very call, once. It is not authority
    // either: it covers the call only if every rule matching it also matched the call he said yes to.
    const rules = matchedRules(facts);
    const yes = binding.approval(hash, rules);
    if (yes.valid) {
      const row = record("approved", verdict.class, "one-shot approval from the chat");
      if (row.failed) return row.failed;
      binding.consumeApproval(hash, rules);
      log(`browser gate: ${tool} allowed once by the chat's yes (${hash.slice(0, 8)})`);
      return { gated: true, class: verdict.class, approved: true, reason: "approved in the chat", decisionId: row.id };
    }
    if (yes.why === "wider") {
      log(`browser gate: the chat's yes for ${tool} does not cover it (also matched by ${yes.added.join(", ")})`);
    }

    // No question is opened from here: the chat asks, through the hook, before the call is made.
    log(`browser gate: ${tool} classed ${verdict.class} on ${origin}, no approval from the chat`);
    const row = record("refused", verdict.class, yes.why === "wider" ? "the chat's yes did not cover the extra rules" : "no approval from the chat");
    if (row.failed) return row.failed;
    const { s, who: owner } = textOf();
    // The head's hook asks before the tool is called, from the labels this service holds. If the shim holds labels this service
    // does not (a post that was lost), the hook saw a call it could not read and let it through, no question exists, and "the chat
    // will ask" would be a loop. Say what to do instead.
    if (who.initiator === "person" && labelsMissing(payload)) {
      log(`browser gate: ${tool} classed ${verdict.class}, but the labels the shim holds are not held here: the chat could not ask`);
      return { gated: true, class: verdict.class, approved: false, labelsStale: true, reason: s.chatLabelsStale(owner) };
    }
    return {
      gated: true,
      class: verdict.class,
      approved: false,
      // Only a person's run has a chat to ask in; a worker or a scheduled run is told so, and to stop.
      ...(who.initiator === "person" ? { askInChat: true, reason: s.chatWillAsk(owner) } : { reason: s.chatNotInChat(owner) }),
    };
  }

  // The question is over (answered, or replaced by a newer ask for the same action): the profile may idle again.
  const unpin = (e, id) => {
    if (!e.holdProfile) return;
    Promise.resolve(holds.release({ profile: e.holdProfile, key: id })).catch(() => {});
  };
  // C1 `preflight`: asked by the head's PreToolUse hook before a browser tool runs. Answers what the
  // chat should do with the call: let it run (`allow`), pause and ask the person (`ask`) or refuse
  // it (`deny`). It reads the pages itself, from the profile's debugging port, so the hash it binds
  // an approval to is the one `decide` will derive from the shim's own page list.
  async function preflight(payload, caller) {
    const s = () => textOf().s;
    const toolUseId = text(payload?.toolUseId, 200);
    const conversationId = text(payload?.conversationId, 200);
    const tenantNow = tenant();
    // The question belongs to the caller the head's signed identity names, never to a user id in the body: no identity, no question.
    const userId = caller?.userId ?? null;
    const tool = text(payload?.tool, 80);
    const server = text(payload?.server, 60);
    const port = Number(payload?.cdpPort);
    const argObject = payload?.args && typeof payload.args === "object" && !Array.isArray(payload.args) ? payload.args : payload?.args === undefined ? {} : null;
    if (!toolUseId || !conversationId || !userId || !tool || !server || !isBrowserMount(server) || !Number.isInteger(port) || port < 1 || port > 65535 || !argObject || payload?.initiator !== "person") {
      return { decision: "deny", reason: s().chatMalformed };
    }
    const profile = text(payload?.profile, 60);
    if (!canReachServer(tenantNow, caller, server) || (profile && mountOfProfile(tenantNow, profile) !== server)) return { decision: "deny", reason: s().chatNoProfile };
    const mine = (e) => e.conversationId === conversationId && e.userId === userId;
    // The head runs the hook again when it resumes the paused call, under the same tool-use id. A yes
    // still standing lets the call through (the shim spends it); a yes already spent or lapsed is
    // refused rather than asked again. A no keeps its stored ask on purpose: the SDK serves the
    // resume from its own record of the answer, so that ask opens no second card, and it is what
    // keeps the interrupt payload of a batch identical to the one that was answered. A `deny` here
    // would drop the call from a parallel batch and make the SDK refuse its approved siblings
    // ("reviewed tool proposal changed"). Any other call of that action is refused by the decline.
    const answeredReply = (e) => {
      if (e.answer !== "approve") return null;
      return binding.approval(e.callHash, e.rules).valid ? { decision: "allow" } : { decision: "deny", reason: s().chatAlreadyAnswered };
    };

    // A tool-use id is the key of an ask, and nothing makes a provider's ids unique: a stored ask is
    // replayed only to the very call it was made for, and any other call under that id is refused.
    const argsHash = createHash("sha256").update(JSON.stringify(argObject)).digest("hex");
    const stored = asks.get(toolUseId);
    if (stored && live(stored)) {
      if (stored.tool !== tool || stored.argsHash !== argsHash || !mine(stored)) return { decision: "deny", reason: s().chatMalformed };
      return answeredReply(stored) ?? stored.reply;
    }
    const running = inflight.get(toolUseId);
    if (running) return running;

    const work = (async () => {
      if (!GATED_TOOLS.has(tool)) return { decision: "allow" };
      const open = await listPages(port).catch((err) => {
        // Nothing names the page then, so it is judged as one that moves money.
        log(`browser gate: preflight could not list the pages on ${port} (${err.message})`);
        return [];
      });
      const pages = open.map(({ url, title }) => ({ url, title }));
      const args = JSON.stringify(argObject).slice(0, 2000);
      // The page the call acts on is the port's, read now: never what a tree said (`pageOnPort`).
      const at = pageOnPort(open, tabs.get(labelsFor(port))?.get(argObject.pageId));
      const facts = { tool, args, target: targetFor(argObject, labelsFor(port), tool, at) };
      // Where the keyboard is after this call, for an Enter that follows it (`submitButtons`): the facts above were read before it.
      if (tool === "click" || tool === "fill" || tool === "fill_form") labelsFor(port).touch(uidsOf(argObject));
      const verdict = classify(facts);
      if (!verdict.gated) return { decision: "allow" };

      const origin = originOf(pages, args);
      const hash = callHash({ tool, args: argObject, origin, exact: true });
      const declineHash = callHash({ tool, args: argObject, origin });
      const rules = matchedRules(facts);
      const row = (verdictName, note) => {
        try {
          return { id: issue(audit.append({ event: "call", tool, verdict: verdictName, class: verdict.class, args: argObject, pages, note, initiator: "person" })) };
        } catch (err) {
          log(`browser gate: decision log write failed (${err.message}), refusing ${tool}`);
          return { failed: { decision: "deny", reason: s().auditUnavailable } };
        }
      };

      if (binding.declined(declineHash)) {
        log(`browser gate: preflight refused ${tool}, the same action (${hash.slice(0, 8)}) was declined`);
        const r = row("refused", "same hash as a declined action");
        return r.failed ?? { decision: "deny", reason: s().declined(textOf().who) };
      }
      if (binding.approval(hash, rules).valid) return { decision: "allow" };

      // The same action asked under another tool-use id and not answered yet (the head issued the
      // call twice): one question serves both, so this one is told to wait and is not asked again.
      // Only while that ask is fresh: a pause holds its run, so a second id for the same action
      // arrives within moments of the first (a parallel batch, a retry of one call). An ask older
      // than `dedupeMs` belongs to a run that stopped, expired or died, and a new ask supersedes it
      // rather than being refused for as long as the old one is remembered (`askMs`, 6 h).
      for (const [id, e] of asks) {
        if (id === toolUseId || e.callHash !== hash || e.answer !== undefined || !live(e) || !mine(e)) continue;
        if (e.askedAt + dedupeMs > now()) {
          log(`browser gate: preflight ${tool} (${hash.slice(0, 8)}) is already asked under ${id.slice(0, 12)}, not asking twice`);
          return { decision: "deny", reason: s().chatAlreadyAsked };
        }
        log(`browser gate: preflight ${tool} (${hash.slice(0, 8)}) supersedes an unanswered ask under ${id.slice(0, 12)}`);
        asks.delete(id);
        unpin(e, id);
      }

      const host = hostFor(tool, argObject, origin);
      const pageId = Number.isInteger(argObject.pageId) ? argObject.pageId : undefined;
      const reply = { decision: "ask", reason: s().chatAsk(own(s().confirmReasons, verdict.class) ?? s().confirmReasonDefault), class: verdict.class, host, ...aboutCall(facts.target, verdict.class, labelsFor(port).texts(pageId)) };
      const r = row("gated", "asked in the chat");
      if (r.failed) return r.failed;
      remember(toolUseId, {
        reply, key: `${verdict.class}@${origin}`, callHash: hash, declineHash, rules, conversationId, userId, server, tool, argsHash,
        class: verdict.class, host, askedAt: now(), decisionId: r.id, pages, args: argObject,
      });
      // The browser must stay up under the open question: the approved call needs the tabs it was asked about.
      const entryAsked = asks.get(toolUseId);
      Promise.resolve()
        .then(async () => {
          const holdProfile = profile || (await challengeDeps.profileForPort(port));
          if (!holdProfile) return;
          entryAsked.holdProfile = holdProfile;
          await holds.hold({ profile: holdProfile, key: toolUseId, kind: "approval", ttlMs: askMs });
          // Answered while the broker was being told: the pin must not outlive the question.
          if (entryAsked.answer !== undefined || asks.get(toolUseId) !== entryAsked) await holds.release({ profile: holdProfile, key: toolUseId });
        })
        .catch((err) => log(`browser gate: could not pin the profile for ${toolUseId.slice(0, 12)} (${err.message})`));
      // Not awaited: a slow push must not hold the run. The tap opens the chat, never a decision link.
      Promise.resolve()
        .then(() => {
          // The element the call acts on, by the name the person sees on it: what they are saying yes to.
          const label = facts.target?.elements?.find((element) => element.found)?.name;
          const message = { ...notificationsIn(locale()).confirm({ host, tool, label }), conversationId, path: appPath({ conversationId }), tag: browserAskTag(toolUseId) };
          return push(message, { userId });
        })
        .catch((err) => log(`browser gate: push for ${toolUseId.slice(0, 12)} failed (${err.message})`));
      return reply;
    })();
    inflight.set(toolUseId, work);
    try {
      return await work;
    } finally {
      inflight.delete(toolUseId);
    }
  }

  // C1 `chat-decision`: the head tells this service what the person answered in the card. Only for
  // an ask this service stored, under the same tool-use id AND conversation (and user). A yes is
  // ONE-SHOT, bound to that ask's call; a no is the usual decline of its hash.
  function chatDecision(payload, caller) {
    const toolUseId = text(payload?.toolUseId, 200);
    const conversationId = text(payload?.conversationId, 200);
    const userId = caller?.userId ?? null;
    const decision = payload?.decision;
    if (!toolUseId || !conversationId || !userId || (decision !== "approve" && decision !== "reject")) {
      return { ok: false, reason: "malformed request" };
    }
    const e = asks.get(toolUseId);
    if (!e || !live(e) || e.conversationId !== conversationId || e.userId !== userId) {
      log(`browser gate: chat decision for an ask this service does not hold (${toolUseId.slice(0, 12)})`);
      return { ok: false, reason: "no such question" };
    }
    if (e.answer) return e.answer === decision ? { ok: true } : { ok: false, reason: "already answered" };
    try {
      audit.append({ event: "answer", tool: e.tool, verdict: decision === "approve" ? "approved" : "declined", class: e.class, args: e.args, pages: e.pages, decisionId: e.decisionId, initiator: "person" });
    } catch (err) {
      // No row, no yes: the approval is what the row is for.
      log(`browser gate: decision log write failed for the chat's answer (${err.message}), not recording it`);
      return { ok: false, reason: "the decision log could not be written" };
    }
    if (decision === "approve") {
      binding.recordApproval(e.callHash, { key: e.key, rules: e.rules });
      log(`browser gate: the chat approved ${e.tool} once (${e.callHash.slice(0, 8)})`);
    } else {
      binding.recordDecline(e.declineHash, { key: e.key, tool: e.tool, class: e.class });
      log(`browser gate: the chat declined ${e.tool} (${e.callHash.slice(0, 8)})`);
    }
    e.answer = decision;
    e.answeredAt = now();
    unpin(e, toolUseId);
    // answered in the card, so its push is off every device. Not awaited, like the push it undoes.
    Promise.resolve()
      .then(() => close([browserAskTag(toolUseId)], { userId: e.userId }))
      .catch((err) => log(`browser gate: closing the push for ${toolUseId.slice(0, 12)} failed (${err.message})`));
    return { ok: true };
  }

  // The shim's reports arrive over an unauthenticated loopback socket, exactly as `/browser-gate`
  // itself does, so nothing in them is trusted beyond a shape: a tool is a short identifier, a
  // decision id is one this route issued, a signal is one the detector can emit, and every
  // string is capped. What a local process that can reach the port can still do is write rows
  // under a kind it picks; the log's initiator answers "who started the run" for the shim, not
  // against a hostile process on the box (docs/develop/servers/browser.md says so).
  const safeTool = (t) => (typeof t === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(t) ? t : "unknown");
  const safeRun = (r) => (typeof r === "string" ? r.slice(0, 80) : null);

  // The shim reports how a call it let through ended. Written as its own row, referencing the
  // decision it belongs to, so the log shows both what was allowed and what then failed.
  function outcome(payload) {
    if (typeof payload?.decisionId !== "string" || !issued.has(payload.decisionId)) {
      log("browser gate: outcome for a decision this process did not issue, ignored");
      return { ok: false };
    }
    const ok = payload?.ok === true;
    try {
      audit.append({
        event: "outcome",
        tool: safeTool(payload?.tool),
        verdict: payload?.verdict === "allowed" ? "allowed" : "approved",
        outcome: ok ? "ok" : "failed",
        decisionId: payload.decisionId,
        initiator: payload?.initiator,
        runId: safeRun(payload?.runId),
        // The tool's own error text is not stored: it can echo what the call typed.
        note: ok ? null : "the tool reported an error",
      });
      return { ok: true };
    } catch (err) {
      log(`browser gate: decision log write failed for an outcome (${err.message})`);
      return { ok: false };
    }
  }

  // The shim saw a bot challenge in a tool result (`browser-guard/challenge-detect.mjs`)
  // and asks for the handoff itself, so the model's recognition of the wall is not what the phone
  // notification depends on. The handoff is the existing one (`handoff.mjs`, one open on the box
  // at a time); this never solves or touches the challenge. The answer carries the text the model
  // reads: that a handoff was raised and that it must wait.
  //
  // Per profile: `holdUntil` is the open handoff's deadline, then a cooldown after it closes, so a
  // page that permanently carries a challenge-looking string cannot raise one notification per
  // snapshot, per cycle.
  const holdUntil = new Map();
  const countedAt = new Map();
  async function challenge(payload) {
    const tool = safeTool(payload?.tool);
    if (!CHALLENGE_SIGNALS.includes(payload?.signal)) {
      log("browser gate: challenge report with an unknown signal, ignored");
      return { raised: false, message: null };
    }
    const signal = payload.signal;
    const { s, who: ownerRef } = textOf();
    const wall = (lead, waiting = false) => s.challengeWall(signal, lead, waiting, ownerRef);
    const port = Number(payload?.cdpPort);
    const who = { initiator: payload?.initiator, runId: safeRun(payload?.runId) };
    const profile = Number.isInteger(port) && port > 0 && port < 65536 ? await challengeDeps.profileForPort(port).catch(() => null) : null;
    const row = (verdict, note) => {
      // Raising a handoff acts on nothing in the browser, so a failed row costs the record only.
      try {
        audit.append({ event: "call", tool, verdict, class: "botChallenge", note, args: {}, ...who });
      } catch (err) {
        log(`browser gate: decision log write failed for a challenge (${err.message})`);
      }
    };
    if (!profile) {
      row("gated", `${signal}; no profile for the CDP port`);
      return { raised: false, message: wall(s.challengeNoProfile(ownerRef)) };
    }
    const held = holdUntil.get(profile) ?? 0;
    if (held > now()) {
      row("gated", `${signal}; handoff open or recently closed`);
      return { raised: false, already: true, message: wall(s.challengeAlreadyOpen, true) };
    }
    // Claimed before any await, so two reports arriving together raise one handoff.
    holdUntil.set(profile, now() + 60_000);
    // A new wall: counted whether or not the owner can be reached to take it, and at most once per cooldown window per profile whatever becomes of the handoff: a page that shows
    // challenge text on every snapshot, with nobody to take the screen or another handoff open, is one wall and not one per report.
    if (now() - (countedAt.get(profile) ?? -Infinity) >= challengeCooldownMs) {
      countedAt.set(profile, now());
      challenges.record(profile);
    }
    // The screen is the profile's owner's to take, and nobody else's.
    const to = await challengeDeps.recipientOf(profile).catch((err) => ({ ok: false, reason: err.message }));
    if (!to.ok) {
      holdUntil.delete(profile);
      row("refused", `${signal}; ${to.reason}`);
      return { raised: false, message: wall(s.challengeNotRaised(to.reason, ownerRef)) };
    }
    let result;
    try {
      result = await challengeDeps.raiseHandoff({
        profile,
        reason: clipLine(s.challengeReason(signal, profile), 90),
        requestedBy: "browser-guard",
        ...(to.userId ? { userId: to.userId } : {}),
      });
    } catch (err) {
      result = { granted: false, reason: err.message };
    }
    if (!result.granted) {
      holdUntil.delete(profile);
      row("refused", `${signal}; handoff not granted: ${String(result.reason).slice(0, 120)}`);
      return { raised: false, message: wall(s.challengeNotRaised(result.reason, ownerRef)) };
    }
    row("gated", `${signal}; handoff raised`);
    holdUntil.set(profile, Date.parse(result.deadline) || now() + 60 * 60 * 1000);
    const closed = () => holdUntil.set(profile, now() + challengeCooldownMs);
    Promise.resolve(result.outcome).then(closed, closed);
    return { raised: true, message: wall(s.challengeRaised(ownerRef), true) };
  }

  // A call refused because a person holds the profile, or because the page changed
  // under the agent since its last snapshot (`handoff-control.mjs`). Not a gate decision, but it
  // is a refused browser call and "what was refused while I was away" has to include it. Written
  // before the refusal is returned. A throw means the row was not written; the caller still
  // refuses (a refusal needs no audit to be safe) and says so.
  function held(payload, code) {
    return issue(audit.append({
      event: "call",
      tool: safeTool(payload?.tool),
      verdict: "refused",
      class: null,
      note: code === "SNAPSHOT_REQUIRED" ? "snapshot-required" : "held",
      initiator: payload?.initiator,
      runId: safeRun(payload?.runId),
    }));
  }

  /**
   * The questions still open that pinned a profile at the broker, with the time each has left. The broker keeps a hold in memory only, so the service says them again on a
   * timer and a restart of the broker does not leave a question under a browser that may be stopped.
   * @returns {{ profile: string, key: string, kind: "approval", ttlMs: number }[]}
   */
  function openHolds() {
    const out = [];
    for (const [key, e] of asks) {
      if (!e.holdProfile || e.answer !== undefined || e.askedAt + askMs <= now()) continue;
      out.push({ profile: e.holdProfile, key, kind: "approval", ttlMs: e.askedAt + askMs - now() });
    }
    return out;
  }

  // Whether this route asked, and so pushed, for a tool-use id (`chat-pause-route.mjs` does not push it again).
  const announced = (toolUseId) => asks.has(toolUseId);

  return { decide, preflight, chatDecision, snapshot, outcome, challenge, held, openHolds, announced };
}

// The pages a profile has open, read from its own debugging port the way the shim reads them
// (`openPages` in `browser-guard/mcp-shim.mjs`): type `page`, address and title.
/**
 * `listPages`, reading with the bearer a container browser's front wants for its open pages. `authFor(port)` answers an `Authorization` header value or null (a devbox's
 * Chrome has a door that admits this service by what it is and wants none).
 */
export function makeListPages({ authFor, fetchImpl = fetch }) {
  return async (cdpPort) => {
    const authorization = await authFor(cdpPort).catch(() => null);
    const res = await fetchImpl(`http://127.0.0.1:${cdpPort}/json/list`, { ...(authorization ? { headers: { authorization } } : {}), signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`the open pages of ${cdpPort} were refused: ${res.status}`);
    const list = await res.json();
    return list.filter((t) => t.type === "page").map((t) => ({ ...(t.id ? { id: t.id } : {}), url: t.url, title: t.title }));
  };
}
const defaultListPages = makeListPages({
  authFor: async (port) => {
    const { served } = await import("./served.mjs");
    return (await served().browserProfiles.authorizationForPort?.(port)) ?? null;
  },
});

// The two things a challenge needs from the host, resolved on first use so that importing this
// module (a test, the server's start-up) loads neither the harness nor the handoff machinery.
function lazyChallengeDeps() {
  return {
    async profileForPort(port) {
      if (!Number.isInteger(port)) return null;
      const { served } = await import("./served.mjs");
      const { browserProfiles } = served();
      const listed = await browserProfiles.list();
      if (listed.enabled === false) return null;
      return listed.profiles.find((p) => Number(new URL(p.cdpUrl).port) === port)?.name ?? null;
    },
    async raiseHandoff(args) {
      const { requestHandoff } = await import("./handoff.mjs");
      return requestHandoff(args);
    },
    async recipientOf(profile) {
      const [{ servedTenant }, { profileRecipient }] = await Promise.all([import("./handoff.mjs"), import("./profile-recipient.mjs")]);
      // A tenant that cannot be read names nobody to ask: the challenge is refused, never sent to whoever happens to be the owner.
      let tenant;
      try {
        tenant = servedTenant();
      } catch (err) {
        return { ok: false, reason: `the installation's tenant cannot be read (${err.message})` };
      }
      return profileRecipient(tenant, profile);
    },
  };
}

const MAX_BODY_BYTES = 256 * 1024;

/**
 * Reads a JSON request body for the three `/browser-gate` routes: `application/json` only (a
 * page's no-cors cross-origin POST can only be `text/plain` or a form type, so this refuses the
 * one thing a web page in the driven browser can send), and at most 256 KiB. Resolves to the
 * parsed value, or throws an Error whose `status` is the HTTP code to answer.
 * @param {import("node:http").IncomingMessage} req
 */
export function readBoundedJson(req) {
  return new Promise((resolve, reject) => {
    const fail = (status, message) => reject(Object.assign(new Error(message), { status }));
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return fail(415, "content-type must be application/json");
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        fail(413, "request body too large");
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        fail(400, "unparseable request");
      }
    });
    req.on("error", (e) => fail(400, e.message));
  });
}

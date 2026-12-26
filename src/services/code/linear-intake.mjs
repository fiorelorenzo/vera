// How a delegated card reaches Vera Code (docs/develop/servers/code.md, "Delegation"): a tracker's webhook, Linear's here and GitHub's in `github-intake.mjs`. A delivery is checked, written down and
// answered before anything is done with it; what it asks is then done from that record, so a restart loses none. What Linear sends, and when,
// is measured in docs/develop/servers/linear-agent-sessions.md.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { GITHUB_WEBHOOK_PATH, githubEventOf, signsGitHub } from "./github-intake.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { MAX_RESOLUTION } from "../escalation/gate-store.mjs";
import { OPEN_SESSIONS } from "./linear.mjs";
import { add } from "./outbox.mjs";
import { mayAnswer, replyTo } from "./run-tools.mjs";
import { byLabel } from "./project-of.mjs";
import { pendingReady } from "./queue.mjs";

export const WEBHOOK_PATH = "/hooks/linear";
export const WEBHOOK_PATHS = [WEBHOOK_PATH, GITHUB_WEBHOOK_PATH];
export const MAX_BODY_BYTES = 1024 * 1024;
const MAX_AGE_MS = 60_000;
/** Linear sends a delivery again for some hours, with the same id. */
const SEEN_TTL_MS = 7 * 24 * 3600_000;
/** The session Linear makes for a delegation is there within this long of the notification of it. */
const SETTLE_MS = 3000;
/** A session that old, against the notification, was not made by the delegation it tells of. */
const SAME_DELEGATION_MS = 10_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_TRIES = 30;

function signs(secret, raw, signature) {
  const expected = createHmac("sha256", secret).update(raw).digest();
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}

/** What the service has to do about a payload, or null for one that asks nothing of it. */
function eventOf(body) {
  const { type, action, appUserId } = body;
  if (type === "AgentSessionEvent") {
    const { agentSession: session, agentActivity: activity } = body;
    if (!session.issueId) return null;
    const about = { sessionId: session.id, cardId: session.issueId, identifier: session.issue?.identifier, team: session.issue?.team?.key, teamId: session.issue?.teamId };
    // A session the app made itself says so here too: it was made by what is already being handled.
    if (action === "created") return activity?.userId === appUserId || session.creatorId === appUserId ? null : { type: "session", mention: Boolean(session.commentId), email: session.creator?.email, ...about };
    if (action === "prompted") return { type: activity?.signal === "stop" ? "stop" : "reply", ...(activity?.signal === "stop" ? {} : { userId: activity?.userId, text: activity?.content?.body, at: Date.parse(activity?.createdAt) || undefined }), ...about };
    return null;
  }
  if (type === "AppUserNotification") {
    const { notification } = body;
    if (!notification.issueId || notification.actorId === appUserId) return null;
    const about = { cardId: notification.issueId, identifier: notification.issue?.identifier, team: notification.issue?.team?.key, teamId: notification.issue?.teamId };
    // A delegation by API, or of a card that had a session before, makes no session and sends no session event: this is all that says it.
    if (action === "issueAssignedToYou") return { type: "assigned", email: notification.actor?.email, since: Date.parse(notification.createdAt), ...about };
    if (action === "issueUnassignedFromYou") return { type: "unassigned", ...about };
    if (action === "issueStatusChanged") return { type: "status", email: notification.actor?.email, ...about };
    return null;
  }
  if (type === "PermissionChange" && body.removedTeamIds?.length) return { type: "teams", teamIds: body.removedTeamIds };
  // A card was made, or changed what says whether it is ready. Sent only where the app subscribes to issues.
  if (type === "Issue" && (action === "create" || ["stateId", "assigneeId", "delegateId", "labelIds", "teamId"].some((field) => body.updatedFrom && field in body.updatedFrom))) {
    const { id, state } = body.data;
    return { type: "changed", cardId: id, ...(state?.type ? { fresh: { ready: state.type === "unstarted" } } : {}) };
  }
  return null;
}

/**
 * @param {{ store: object, board: object, tracker: (id: string) => object, secretOf: (id: string) => string, installations: { id: string, delegators?: { email: string, person?: string }[] }[], projects: { id: string, installation: string, team?: string }[], owner: string, languages: object, flush: () => Promise<void>, now?: () => number, log?: (event: object) => void }} args
 *   `tracker` gives an installation's adapter, `secretOf` its webhook signing secret, `flush` sends what was just written for the tracker.
 */
export function createLinearIntake({ languages, questions, store, board, tracker, secretOf, installations, projects, owner, reply = async () => false, rework = async (key) => board.rework(key), ready, flush, now = Date.now, log = () => {} }) {
  const isGitHub = (installation) => installation.tracker === "github";

  const signedBy = (raw, header, github) => {
    const signature = Buffer.from(String(header ?? ""), "hex");
    return installations.find((installation) => {
      const { id } = installation;
      if (isGitHub(installation) !== github) return false;
      try {
        const secret = secretOf(id);
        // Anybody can sign with an empty key.
        if (!secret) throw new Error("it is empty");
        return github ? signsGitHub(secret, raw, header) : signs(secret, raw, signature);
      } catch (error) {
        log({ level: "warn", msg: "webhook secret not read", installation: id, error: error.message });
        return false;
      }
    });
  };

  /** The person of this installation a tracker account is, when they may start work. */
  const personOf = (installation, email) => {
    const { delegators } = installation;
    // Nobody knows the owner's login, so GitHub has no default: the list says who.
    if (isGitHub(installation)) return delegators?.find((each) => each.login.toLowerCase() === email?.toLowerCase())?.person.toLowerCase() ?? null;
    const allowed = delegators?.length ? delegators : [{ email: owner }];
    const found = allowed.find((each) => each.email.toLowerCase() === email?.toLowerCase());
    return found ? (found.person ?? found.email).toLowerCase() : null;
  };

  /** `{ project }` of a card of `team` with these labels, or `{ refused, labels }` (`project-of.mjs`). */
  const projectOf = (installation, team, labels) => {
    const own = projects.filter((project) => project.installation === installation.id);
    // An issue's project is the one that works its repository.
    if (isGitHub(installation)) return { project: own.find((project) => project.repos.some(({ repo }) => repo.toLowerCase() === team.toLowerCase())) };
    const teamed = own.filter((project) => project.team === team);
    return byLabel(teamed.length ? teamed : own.filter((project) => !project.team), labels);
  };

  /** The session a delegation without a session event is answered in: the one Linear made for it, else one still open, else a new one. */
  async function sessionFor(linear, { cardId, since, id }) {
    const { viewer, agentSessions } = await linear.call("query { viewer { id } agentSessions(first: 50) { nodes { id status createdAt appUser { id } issue { id } } } }");
    const ours = agentSessions.nodes.filter((session) => session.appUser.id === viewer.id && session.issue?.id === cardId);
    const made = ours.find((session) => Date.parse(session.createdAt) >= since - SAME_DELEGATION_MS);
    if (made) return { sessionId: made.id, first: "first" };
    const open = ours.find((session) => OPEN_SESSIONS.has(session.status));
    if (open) return { sessionId: open.id, first: id };
    const data = await linear.call("mutation($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { agentSession { id } } }", { input: { issueId: cardId } });
    return { sessionId: data.agentSessionCreateOnIssue.agentSession.id, first: "first" };
  }

  async function handle(event) {
    const installation = installations.find(({ id }) => id === event.installation);
    if (!installation) return;
    if (event.type === "teams") return board.cancelTeams(installation.id, event.teamIds);
    const { cardId } = event;
    const key = `${installation.id}:${cardId}`;
    /** One activity in a session, once for each `name`. It goes ahead of what else waits to be written: Linear shows a session with none as lost. */
    const say = (sessionId, type, body, name) => store.update((state) => add(state, { key: `${key}/session/${sessionId}/${name}`, installation: installation.id, card: cardId, kind: "activity", sessionId, content: { type, body }, urgent: true }, now()));
    /**
     * A `thought` leaves the session at work, so it is for a session whose card is in hand, where a run follows; anywhere else a `response`
     * closes what was said.
     */
    const kindIn = (sessionId) => {
      const held = store.state.cards[key];
      return held && held.state !== "done" && (held.sessionId === sessionId || held.again?.sessionId === sessionId) ? "thought" : "response";
    };

    /** The intake's sentences in a language: what is written in the card's session is in the card's. */
    const sentences = (tag) => {
      const { intake } = chatStrings(tag).code;
      return isGitHub(installation) ? { ...intake, ...intake.github } : intake;
    };
    let says = sentences(languages.of(store.state.cards[key]));

    if (event.type === "stop") {
      const delivering = board.stop(key) === "delivering";
      return say(event.sessionId, "response", delivering ? says.delivering : says.stopped, event.id);
    }
    // A transferred issue is another one now: nothing is said where it was.
    if (event.type === "gone") return board.cancel(key);
    if (event.type === "edited") {
      const held = store.state.cards[key];
      const trusted = personOf(installation, event.email);
      if (!held || held.state === "done") return;
      // Nothing was delegated of a ready one: it leaves the queue without a word, and is not listed again until it is approved again.
      if (!trusted && pendingReady(held)) return board.drop(key);
      if (trusted) return board.reword(key, event.words);
      if (board.cancel(key) === "cancelled") say(cardId, "response", says.edited, event.id);
      return;
    }
    if (event.type === "reply") {
      // From somebody who may delegate. In the session the run asked in, and written after it asked: the answer to that question. Else, on a
      // card whose pull request waits, one more round.
      const held = store.state.cards[key];
      const ask = held?.ask;
      const answers = ask && event.sessionId === (ask.sessionId ?? held.sessionId) && !(event.at < ask.at);
      const after = !ask && held?.answeredIn === event.sessionId;
      if (event.userId && event.text && (answers || after || held?.pr)) {
        const { user } = await tracker(installation.id).call("query($id: String!) { user(id: $id) { email } }", { id: event.userId });
        const person = personOf(installation, user?.email);
        if (person) {
          const told = (body) => say(event.sessionId, "thought", body, event.id);
          if (answers) {
            if (ask.answer !== undefined) return told(says.alreadyAnswered);
            if (!mayAnswer(ask, person, owner)) return told(says.askedOther);
            try {
              await questions.resolve({ gateId: ask.gate, resolution: replyTo(ask, event.text).slice(0, MAX_RESOLUTION) });
              return told(says.answered);
            } catch (error) {
              // Answered in Vera in the meantime: that answer stands.
              if (error.code === "ALREADY_RESOLVED") return told(says.alreadyAnswered);
              log({ level: "warn", msg: "linear answer not taken", card: key, error: error.message });
            }
          } else if (held.pr && (await reply(key, event.id, event.text))) return;
          else if (after) return told(says.alreadyAnswered);
        }
      }
      return say(event.sessionId, kindIn(event.sessionId), says.reply, event.id);
    }

    const linear = tracker(installation.id);
    // The card as it is now decides, not what an event said of it a moment or an hour ago.
    const card = await linear.readCard(cardId);
    board.learn(key, card);
    if (event.type === "status") {
      const held = store.state.cards[key];
      const named = projects.find(({ id }) => id === held?.project)?.states?.rework;
      if (named) {
        const there = card.state?.toLowerCase() === named.toLowerCase() && card.delegated && !card.closed;
        const moved = there && !held.inRework && Boolean(personOf(installation, event.email));
        // Moved there by somebody who may not delegate: seen, and nothing starts.
        const outcome = moved ? await rework(key) : null;
        board.seenInRework(key, there);
        if ((outcome === "restarted" || outcome === "merged") && held.sessionId) say(held.sessionId, outcome === "merged" ? "response" : "thought", outcome === "merged" ? says.tooLate : says.restarted, event.id);
        if (there) return;
      }
    }
    if (event.type === "unassigned" || event.type === "status") {
      if (event.type === "unassigned" ? card.delegated : !card.closed) return;
      const session = store.state.cards[key]?.sessionId;
      if (board.cancel(key) === "cancelled" && session) say(session, "response", event.type === "unassigned" ? says.unassigned : says.closed, event.id);
      return;
    }

    let { sessionId } = event;
    let first = "first";
    if (event.type === "assigned") {
      if (!card.delegated || card.closed) return;
      // An issue has one status comment, whichever delegation this is.
      ({ sessionId, first } = isGitHub(installation) ? { sessionId: cardId, first: event.id } : await sessionFor(linear, event));
    }
    // A delegation tells of itself twice, by its session and by the notification: whichever comes first does the work.
    const name = `${key}/session/${sessionId}/${first}`;
    if (Object.hasOwn(store.state.sent, name) || store.state.outbox.some((entry) => entry.key === name)) return;
    const answer = (type, body) => say(sessionId, type, body, first);

    // A card not in hand yet is read for the language to answer in; one in hand keeps its own.
    let spoken = null;
    if (!store.state.cards[key]?.language) {
      const { project } = projectOf(installation, event.team, card.labels);
      spoken = await languages.decide({ installation: installation.id, project: project?.id, id: cardId, words: event.words });
      if (spoken) says = sentences(spoken.language);
    }

    const person = personOf(installation, event.email);
    // Vera delegating a ready card to herself may tell of itself too, with nobody's address: there is nobody to refuse.
    if (!person && !event.email && store.state.cards[key]?.taken) return;
    if (!person) return answer("response", says.notAllowed);
    if (card.closed) return answer("response", says.finished);
    if (!card.delegated) return answer("response", says.notDelegated);
    // A card already in hand keeps its project, whatever its labels say now. A ready one Vera had not started is delegated as any other.
    const held = store.state.cards[key];
    const inHand = held && held.state !== "done" && !pendingReady(held);
    // A mention on a card already in hand leaves the run in the session it has.
    if (event.mention && inHand) return answer(kindIn(sessionId), says.already);
    const { project, refused, labels } = inHand ? { project: projects.find(({ id }) => id === held.project) } : projectOf(installation, event.team, card.labels);
    if (refused) return answer("response", says[refused](labels.join(", ")));
    if (!project) return answer("response", says.noProject);
    const { queued } = board.enqueue({ installation: installation.id, project: project.id, delivery: event.id, sessionId, person, ...spoken, card: { id: cardId, identifier: event.identifier, title: card.title, words: event.words, priority: card.priority, createdAt: card.createdAt, team: event.teamId, due: card.due, position: card.position, blockedBy: card.blockedBy } });
    // Delegated while already in its rework state: this delegation is the new start.
    const inRework = project.states?.rework;
    if (inRework) board.seenInRework(key, card.state?.toLowerCase() === inRework.toLowerCase());
    return answer(kindIn(sessionId), queued ? says.queued : says.already);
  }

  const drop = ({ installation, id }) => store.update((state) => (state.intake.inbox = state.intake.inbox.filter((each) => each.installation !== installation || each.id !== id)));

  function retry({ installation, id }, error) {
    store.update((state) => {
      const event = state.intake.inbox.find((each) => each.installation === installation && each.id === id);
      event.tries += 1;
      event.notBefore = error.resetAt ?? now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** event.tries);
    });
  }

  let running = false;
  let again = false;

  return {
    /**
     * One delivery of the webhook: the HTTP status and answer. Nothing is asked of the tracker here.
     *
     * @param {Record<string, string | undefined>} headers
     * @param {Buffer} raw - the body as it came: the signature is over its bytes.
     * @returns {[number, object]}
     */
    receive(headers, raw) {
      const github = headers["x-hub-signature-256"] !== undefined;
      const installation = signedBy(raw, headers[github ? "x-hub-signature-256" : "linear-signature"], github);
      if (!installation) return [401, { error: "not signed by the tracker" }];
      // The delivery id is not signed: the same signed bytes under another id are the same delivery.
      const bytes = `${installation.id}:body:${createHash("sha256").update(raw).digest("hex")}`;
      let body;
      let event;
      try {
        body = JSON.parse(raw);
        event = github ? githubEventOf(headers["x-github-event"], body) : eventOf(body);
      } catch {
        return [400, { error: "not a payload of the tracker" }];
      }
      // GitHub signs no time: a delivery sent again is known by its bytes, and the issue is read before anything is done.
      if (!github && !(Math.abs(now() - body.webhookTimestamp) <= MAX_AGE_MS)) return [401, { error: "too old" }];
      const delivery = headers[github ? "x-github-delivery" : "linear-delivery"];
      if (!delivery) return [400, { error: "a delivery id is required" }];
      const seen = `${installation.id}:${delivery}`;
      if (Object.hasOwn(store.state.intake.seen, seen) || Object.hasOwn(store.state.intake.seen, bytes)) return [200, { repeat: true }];
      // Something moved: the next look for ready cards need not wait its turn. There is nothing else to do about it, so nothing is queued.
      const moved = event?.type === "changed";
      if (moved || event?.type === "status" || event?.type === "unassigned") ready?.poke(installation.id);
      // What the payload says may already take a ready card out of the queue, or free one that was held back.
      if (moved) {
        if (event.fresh) board.learn(`${installation.id}:${event.cardId}`, event.fresh);
        // Nothing else to do, so nothing of it is written down.
        return [200, {}];
      }
      store.update((state) => {
        for (const [old, at] of Object.entries(state.intake.seen)) if (now() - at > SEEN_TTL_MS) delete state.intake.seen[old];
        state.intake.seen[seen] = now();
        state.intake.seen[bytes] = now();
        if (event) state.intake.inbox.push({ ...event, at: event.at ?? now(), id: delivery, installation: installation.id, tries: 0, notBefore: event.type === "assigned" && !github ? now() + SETTLE_MS : 0 });
      });
      return [200, {}];
    },

    /** Does what the deliveries written down ask. One pass at a time; a delivery that arrives during one is taken by it. */
    async process() {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          // What failed holds back the later events of its card, so they are done in the order they came.
          const held = new Set();
          for (const event of [...store.state.intake.inbox]) {
            const card = `${event.installation}:${event.cardId}`;
            if (held.has(card)) continue;
            if (event.notBefore > now()) {
              if (event.tries) held.add(card);
              continue;
            }
            try {
              await handle(event);
              drop(event);
            } catch (error) {
              log({ level: "warn", msg: "webhook event not handled", installation: event.installation, event: event.type, card: event.cardId, error: error.message });
              if (error.kind === "permanent" || event.tries + 1 >= MAX_TRIES) drop(event);
              else {
                retry(event, error);
                held.add(card);
              }
              continue;
            }
            await flush();
          }
        } while (again);
      } finally {
        running = false;
      }
    },
  };
}

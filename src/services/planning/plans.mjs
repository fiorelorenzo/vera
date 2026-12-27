// What happens to a plan (docs/develop/servers/planning.md): a voice starts it in a project chat, records what it found, asks and
// proposes; the person answers in a question row or on an artifact; the tick takes each answer in once, and the plan goes on
// by itself in its chat. A yes to a proposal files it on the tracker the project links, as its person (`filing/`). Every step is
// written down before it is done elsewhere, so a restart at any point does it again under the same names and nothing happens
// twice.
import { ownerOf } from "../../tenant/scope.mjs";
import { randomBytes } from "node:crypto";
import { plainText } from "../../shared/question.mjs";
import { PlanError } from "./error.mjs";
import { UNDO_MS } from "./filing/engine.mjs";
import { newFiling, updatesOf } from "./filing/index.mjs";
import { LIMITS, dueToGoOn, findingsOf, isDone, isOpen, isUndoing, newPlanId, questionsOf, turnInput, viewOf } from "./plan.mjs";
import { editTree, revise, toFile } from "./tree.mjs";
import { applyOverlaps, searchBoard, toCompare } from "./overlap.mjs";

const MAX_RETRY_MS = 3600_000;
/** How often a filing that keeps failing is tried before it stops for the person. */
const MAX_TRIES = 8;
/** How long one process holds a filing it is working on; renewed at every step, taken over when it lapses. */
const LEASE_MS = 5 * 60_000;
/** What a plan cannot do until its person has put something right: looked at again when they say yes. */
const RECHECKED = new Set(["sign_in", "access", "denied", "full", "no_issues", "app_read_only", "tracker", "no_pages"]);
/** Whether another process took the filing over: this one stops and leaves it. */
const LEASE_LOST = Symbol("lease lost");
/** The number of cards and updates a yes writes. */
const writes = (proposal) => toFile(proposal).length + updatesOf(proposal).length;
/** Whether two targets are the same place, taking the same things with them: all a yes is given to. */
const placeOf = (target) => JSON.stringify([target?.tracker, target?.server, target?.id, target?.newProject, target?.team?.id, target?.repository?.id, target?.like, target?.cannot, target?.blocked?.code]);
const sameTarget = (a, b) => placeOf(a) === placeOf(b);
/** How often a plan that waits for its person is checked to still have its project and its chat. */
const PROBE_MS = 3600_000;
/** Why a plan stopped that working on it again puts right. */
const RESUMED_BY_WORK = new Set(["drawing", "gone", "moved"]);
const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const gateKey = (planId, question) => `${planId}/${question}`;
const PROPOSAL = "proposal";

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createPlanStore>} deps.store
 * @param {{ list(userId: string): Promise<{ id: string }[]> }} deps.records - the projects a person can read (`projects/records.mjs`)
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list" | "resolve">} deps.gates
 * @param {() => Promise<object[]>} [deps.artifacts] - the manifests of the artifacts published from a chat (`artifacts.mjs`)
 * @param {(turn: { userId: string, conversationId: string, plan: string, round?: number, since?: number, input?: string, cancel?: boolean, probe?: boolean, project?: string }) => Promise<{ state: "queued" | "running" | "done" | "failed", reason?: string }>} deps.turn
 *   The head: admits a round's turn and says where it stands, takes a waiting one back (`cancel`), or says whether the chat is still the project's (`probe`).
 * @param {ReturnType<typeof import("./filing/index.mjs").createFiler>} deps.filer - files an approved proposal as its person.
 * @param {null | ReturnType<typeof import("./overlap.mjs").createOverlapCheck>} [deps.overlaps] - compares a proposal with the project's board.
 * @param {null | ReturnType<typeof import("./board.mjs").createBoardReader>} [deps.readBoard]
 * @param {(notice: { userId: string, title: string, text: string }) => void} [deps.notify]
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["planning"]} deps.strings
 */
export function createPlans({ store, records, gates, artifacts = async () => [], turn, filer, overlaps = null, readBoard = null, notify = () => {}, strings, now = Date.now, log = () => {} }) {
  const reaches = async (userId, project) => (await records.list(userId)).some(({ id }) => id === project);
  const busy = new Set();
  /** The filings under way in this process, which the tick does not wait for: thirty cards take longer than a tick. */
  const filings = new Map();
  const me = randomBytes(8).toString("hex");
  const locks = new Map();
  const probed = new Map();
  const elsewhere = new Map();

  /**
   * One at a time per plan in this process: asking its questions, so that a tool call and the tick ask once, and handing its
   * turn to the head, so that a drop is never overtaken by it.
   */
  function locked(id, work) {
    const run = (locks.get(id) ?? Promise.resolve()).then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(id, tail);
    void tail.then(() => locks.get(id) === tail && locks.delete(id));
    return run;
  }

  const listGates = async () => {
    const { gates: all } = await gates.list({ kind: "gate" });
    const byId = new Map();
    const byKey = new Map();
    for (const gate of all) {
      const plan = gate.form?.plan;
      if (!plan) continue;
      byId.set(gate.id, gate);
      if (gate.status === "pending") byKey.set(gateKey(plan.id, plan.question), gate);
    }
    return { byId, byKey };
  };

  const factOf = (plan) => ({ type: "plan", id: plan.id, ...(plan.conversationId ? { chat: plan.conversationId } : {}) });

  /** The question as the gate store holds it: what a surface draws (`about`) and the words a push says. */
  function gateOfQuestion(plan, question) {
    const open = question.options.length === 0;
    const skip = question.optional ? [strings.skip] : [];
    const choices = question.options.filter((option) => !skip.includes(option));
    let options = [];
    let answers = [];
    let requestedSchema;
    if (!open) {
      options = [...choices, ...skip];
      answers = options.map((option) => ({ value: option, label: option, ...(option === question.recommended ? { consequence: "recommended" } : {}) }));
    } else if (question.optional) {
      options = [strings.send, ...skip];
      answers = [
        { value: strings.send, label: strings.send, text: { name: "text", label: strings.answerField, required: true, maxLength: LIMITS.answer } },
        { value: strings.skip, label: strings.skip },
      ];
      requestedSchema = { type: "object", properties: { answer: { type: "string", enum: [...options] }, text: { type: "string", maxLength: LIMITS.answer } }, required: ["answer"] };
    }
    return {
      question: [plan.title, question.text, ...choices.map((option) => `- ${option}`)].join("\n"),
      options,
      userId: plan.by,
      ...(question.silent ? { silent: true } : {}),
      form: {
        about: { v: 1, kind: "plan-question", title: question.text, card: plainText(plan.title, 200) ?? plan.id, facts: [factOf(plan)], links: [], answers },
        plan: { id: plan.id, question: question.id, count: question.count ?? 1 },
        ...(requestedSchema ? { requestedSchema } : {}),
      },
    };
  }

  /**
   * That a proposal waits: its question opens the plan, where it is read and approved. It offers no yes, since a yes names
   * the version the person saw and only the tree sends one.
   */
  function gateOfProposal(plan) {
    const { title } = plan.proposal;
    return {
      question: [title, strings.proposalReady(writes(plan.proposal))].join("\n"),
      options: [strings.drop],
      userId: plan.by,
      form: {
        about: {
          v: 1,
          kind: "plan",
          title: plainText(title, 200) ?? plan.id,
          facts: [factOf(plan)],
          links: [],
          answers: [{ value: strings.drop, label: strings.drop, consequence: "nothing-created" }],
        },
        plan: { id: plan.id, question: PROPOSAL },
      },
    };
  }

  /** Asks what has no gate yet: a new question, one a crash left unasked, or one whose gate is gone. */
  const ensureGates = (id, known) =>
    locked(id, async () => {
      let plan = await store.get(id);
      if (!plan || isDone(plan)) return plan;
      let held = known;
      const ask = async (question, make) => {
        held ??= await listGates();
        const found = held.byKey.get(gateKey(plan.id, question));
        return found ? found.id : (await gates.create(make())).gateId;
      };
      for (const question of plan.questions) {
        if (!isOpen(question) || question.artifact || question.gate) continue;
        const gate = await ask(question.id, () => gateOfQuestion(plan, question));
        plan = await store.change(id, (next) => {
          next.questions.find((each) => each.id === question.id).gate = gate;
        });
      }
      if (plan.proposal && !plan.proposal.decision && !plan.proposal.gate) {
        const gate = await ask(PROPOSAL, () => gateOfProposal(plan));
        plan = await store.change(id, (next) => {
          next.proposal.gate = gate;
        });
      }
      return plan;
    });

  /** Takes a question back from the person. False when they answered it first. */
  async function withdraw(gateId) {
    if (!gateId) return true;
    try {
      await gates.resolve({ gateId, resolution: strings.drop, closed: "withdrawn" });
    } catch (error) {
      if (error.code === "ALREADY_RESOLVED") return false;
      if (!/not found/.test(error.message)) throw error;
    }
    return true;
  }

  const withdrawAll = async (plan) => {
    for (const question of plan.questions) if (isOpen(question) && question.gate) await withdraw(question.gate);
    if (plan.proposal && !plan.proposal.decision) await withdraw(plan.proposal.gate);
  };

  /**
   * The gates of `byId` and the ones the plan names that it lacks, as one made after that look: each asked for by its id, and
   * null only where there is none.
   */
  async function lookUp(plan, byId) {
    const named = [...plan.questions.filter(isOpen).map((question) => question.gate), plan.proposal?.decision ? null : plan.proposal?.gate];
    const unseen = named.filter((id) => id && !byId.has(id));
    if (!unseen.length) return byId;
    const found = new Map(byId);
    for (const gateId of unseen) {
      const { gates: [gate], unreadable } = await gates.list({ gateId });
      if (gate || !unreadable?.length) found.set(gateId, gate ?? null);
    }
    return found;
  }

  /** What a resolved gate says, written into the plan. A gate `byId` does not speak of is left for the next look. */
  function takeAnswers(plan, byId) {
    let changed = false;
    for (const question of plan.questions) {
      if (!isOpen(question) || !question.gate) continue;
      const gate = byId.get(question.gate);
      if (gate === undefined) continue;
      // A gate that is gone or lapsed was answered by nobody: asked again.
      if (gate === null || gate.closed === "expired") {
        delete question.gate;
        changed = true;
        continue;
      }
      if (gate.status !== "resolved") continue;
      changed = true;
      if (gate.closed) {
        question.withdrawn = true;
        continue;
      }
      const content = gate.answer?.content ?? { answer: gate.resolution };
      question.answeredAt = Date.parse(gate.resolvedAt);
      if (question.optional && content.answer === strings.skip) question.skipped = true;
      else Object.assign(question, { answer: String(content.text ?? content.answer).trim(), answeredBy: plan.by, where: "chat" });
    }
    const { proposal } = plan;
    if (proposal && !proposal.decision && proposal.gate) {
      const gate = byId.get(proposal.gate);
      // Gone, lapsed or taken back with nothing decided, as by a redo that then failed: asked again.
      if (gate === null || gate?.closed) {
        delete proposal.gate;
        changed = true;
      } else if (gate?.status === "resolved") {
        changed = true;
        if (gate.resolution === gate.options.at(-1)) {
          proposal.decision = "drop";
          plan.stage = "dropped";
        } else if (gate.options.length === 2 && gate.resolution === gate.options[0] && proposal.version === 1) {
          // The yes of 1.0.0-rc.90's question, which listed the cards it was said to: they are still those.
          proposal.decision = "create";
          // As a yes on the tree does: what had stopped the plan does not hold the cards back.
          delete plan.halted;
          plan.wake = null;
        } else delete proposal.gate;
      }
    }
    return changed;
  }

  /** Published from the plan's chat since it started, and not yet one of its drawings. */
  const isNewDrawing = (plan, artifact) =>
    artifact.owner === plan.by && !plan.drawings.includes(artifact.slug) && artifact.conversationId === plan.conversationId && Date.parse(artifact.createdAt) >= plan.createdAt - 1000;

  /**
   * Whether the plan's chat may still give it a new drawing: what is drawn in a chat moved to another project belongs to
   * that project. Asked of the head when there is one to take; a chat found elsewhere is asked about again only later.
   */
  async function drawsHere(plan, published) {
    if (!published.some((artifact) => isNewDrawing(plan, artifact))) return false;
    const key = `${plan.id}/${plan.conversationId}`;
    if (now() - elsewhere.get(key) < PROBE_MS) return false;
    try {
      const outcome = await turn({ userId: plan.by, conversationId: plan.conversationId, plan: plan.id, project: plan.project, probe: true });
      if (outcome.state === "done") return true;
      elsewhere.set(key, now());
    } catch (error) {
      log({ level: "warn", msg: "the head did not say whether a plan's chat is there", plan: plan.id, error: error.message });
    }
    return false;
  }

  /**
   * The artifacts published from the plan's chat since it started are its drawings (`adopt`: the chat is still the
   * project's), and stay its own wherever they are published again from; their answers are the plan's. One closed with a
   * question still open leaves it `lapsed`.
   */
  function takeDrawings(plan, published, adopt) {
    let changed = false;
    const mine = published.filter((artifact) => (artifact.owner === plan.by && plan.drawings.includes(artifact.slug)) || (adopt && isNewDrawing(plan, artifact)));
    for (const artifact of mine) {
      if (!plan.drawings.includes(artifact.slug)) {
        plan.drawings.push(artifact.slug);
        changed = true;
      }
      const asking = new Set();
      for (const asked of artifact.questions) {
        const id = `${artifact.slug}:${asked.id}`;
        asking.add(id);
        let question = plan.questions.find((each) => each.id === id);
        // Published again, it asks again: what was said of the last version is no answer to this one.
        if (!question || question.published !== artifact.createdAt) {
          const fresh = { id, text: plainText(asked.text, LIMITS.question) ?? id, options: (asked.options ?? []).map((option) => plainText(option, LIMITS.option) ?? "-"), optional: asked.optional === true, artifact: artifact.slug, where: "artifact", published: artifact.createdAt };
          if (question) plan.questions[plan.questions.indexOf(question)] = fresh;
          else plan.questions.push(fresh);
          question = fresh;
          changed = true;
        }
        // Answers may change until the page's post into the chat makes them final.
        if (!isOpen(question) || !artifact.postedAt) continue;
        question.answeredAt = Date.parse(artifact.postedAt);
        if (asked.answer) Object.assign(question, { answer: String(asked.answer.value), answeredBy: plan.by });
        else question.skipped = true;
        changed = true;
      }
      // What the newest version asks no more is taken back.
      for (const question of plan.questions) {
        if (question.artifact !== artifact.slug || !isOpen(question) || asking.has(question.id)) continue;
        question.withdrawn = true;
        changed = true;
      }
    }
    // A closed artifact takes its open questions with it.
    for (const question of plan.questions) {
      if (question.artifact && isOpen(question) && !published.some((artifact) => artifact.slug === question.artifact)) {
        Object.assign(question, { withdrawn: true, lapsed: true });
        changed = true;
      }
    }
    return changed;
  }

  function stop(plan, reason) {
    notify({ userId: plan.by, title: plan.title, text: strings.stopped[reason] ?? strings.stopped.error });
  }

  /** Claims the next round: what the voice is told is written down with it, once. */
  async function claim(plan) {
    if (!(await reaches(plan.by, plan.project))) return halt(plan.id, "access");
    for (const question of plan.questions.filter((each) => isOpen(each) && each.gate)) {
      // Answered just now: the next look takes it in, and the plan goes on with it.
      if (!(await withdraw(question.gate))) return plan;
    }
    return store.change(plan.id, (next) => {
      if (!dueToGoOn(next, now())) return false;
      const round = next.round + 1;
      for (const question of next.questions) {
        if (isOpen(question) && !question.artifact) question.skipped = true;
        if (question.told === undefined && (question.answeredAt !== undefined || question.skipped || question.lapsed)) question.told = round;
      }
      for (const request of next.requests ?? []) request.told ??= round;
      next.round = round;
      delete next.again;
      // The voice reads again with what it was told, until it asks or proposes.
      next.base = "reading";
      next.wake = { round, since: now(), state: "queued", input: turnInput(next, round) };
      return true;
    });
  }

  const turnOf = (plan) => ({ userId: plan.by, conversationId: plan.conversationId, plan: plan.id, round: plan.wake.round, since: plan.wake.since, input: plan.wake.input });

  /** Takes back a turn still waiting for the chat. One already running finishes. */
  async function cancelTurn(plan) {
    if (plan.wake?.state === "queued") await turn({ ...turnOf(plan), cancel: true });
  }

  /** Asks the head to run the claimed round; the head runs a round once, however often it is asked. */
  const deliver = ({ id, wake }) =>
    locked(id, async () => {
      const plan = await store.get(id);
      if (plan && !isDone(plan) && plan.wake?.round === wake.round && plan.wake.state !== "failed") await hand(plan);
    });

  async function hand(plan) {
    const { round, since } = plan.wake;
    let outcome;
    try {
      outcome = await turn(turnOf(plan));
    } catch (error) {
      log({ level: "warn", msg: "the head did not take a plan's turn", plan: plan.id, error: error.message });
      return;
    }
    let failed = false;
    const after = await store.change(plan.id, (next) => {
      if (next.wake?.round !== round || next.wake.state === "failed") return false;
      if (outcome.state === "done") {
        next.wake = null;
      } else if (outcome.state === "failed") {
        failed = true;
        next.wake = { round, since, state: "failed", reason: outcome.reason ?? "error", failedAt: now() };
        // Nobody was told: the next round carries these again.
        for (const said of [...next.questions, ...(next.requests ?? [])]) if (said.told === round) delete said.told;
      } else {
        if (next.wake.state === outcome.state) return false;
        next.wake.state = outcome.state;
      }
      return true;
    });
    if (failed && after) stop(after, after.wake.reason);
  }

  /** Stops a plan and says so once: nothing of it moves again until the person asks. */
  async function halt(id, reason, also) {
    const halted = await store.change(id, (next) => {
      next.halted = reason;
      also?.(next);
    });
    stop(halted, reason);
    return halted;
  }

  /**
   * Why a plan that waits for its person can no longer go on, or null: its project or its chat went while nobody was looking.
   * Looked at once in a while, not at every tick.
   */
  async function lost(plan) {
    if (plan.halted || plan.wake || !["answers", "drawing", "approval"].includes(plan.waitsFor?.kind)) return null;
    const last = probed.get(plan.id);
    if (last !== undefined && now() - last < PROBE_MS) return null;
    probed.set(plan.id, now());
    if (!(await reaches(plan.by, plan.project))) return "access";
    try {
      const outcome = await turn({ userId: plan.by, conversationId: plan.conversationId, plan: plan.id, project: plan.project, probe: true });
      return outcome.state === "failed" ? (outcome.reason ?? "error") : null;
    } catch (error) {
      log({ level: "warn", msg: "the head did not say whether a plan's chat is there", plan: plan.id, error: error.message });
      probed.delete(plan.id);
      return null;
    }
  }

  /** Stops it for what was lost. In a project that is not theirs to read, its questions are asked no more. */
  async function abandon(plan, reason) {
    if (reason === "access") {
      await withdrawAll(plan);
      await store.change(plan.id, (next) => {
        for (const question of next.questions) delete question.gate;
        if (next.proposal) delete next.proposal.gate;
      });
    }
    return halt(plan.id, reason);
  }

  /** Claims the plan's filing for this process, or answers null where another holds it. */
  async function lease(id) {
    let held = false;
    const plan = await store.change(id, (next) => {
      const filing = next.proposal.filing;
      held = !(filing.lease && filing.lease.by !== me && filing.lease.until > now());
      if (!held) return false;
      filing.lease = { by: me, until: now() + LEASE_MS };
    });
    return held ? plan : null;
  }

  /** A plan approved by a release that filed through Vera Code, or by its old question: where it goes is looked at now. */
  async function prepared(plan) {
    if (plan.proposal.filing) return plan;
    const target = plan.proposal.target ?? (await filer.inspect(plan, plan.proposal));
    return store.change(plan.id, (next) => {
      if (next.proposal.filing) return false;
      const filing = newFiling(target, now());
      for (const [id, key] of Object.entries(next.proposal.created)) filing.cards[id] = { ref: key, key, legacy: true };
      next.proposal.filing = filing;
    });
  }

  /**
   * One step of filing or of taking back, written down as it goes (`filing/engine.mjs`). A tracker that does not answer is asked
   * again later; a refusal stops the plan where it is, saying what is missing.
   */
  async function work(id) {
    let plan = await store.get(id);
    if (!plan) return;
    const undo = isUndoing(plan);
    if (!undo && (plan.halted || plan.stage !== "filing")) return;
    if (!(await reaches(plan.by, plan.project))) return void (await stopFiling(id, { code: "project_access" }, undo));
    try {
      if (!undo) plan = await prepared(plan);
    } catch (error) {
      return void (await failed(id, error, undo));
    }
    plan = await lease(id);
    if (!plan) return;
    const state = () => plan.proposal.filing;
    const save = async (apply) => {
      plan = await store.change(id, (next) => {
        if (next.proposal.filing.lease?.by !== me) throw LEASE_LOST;
        apply(next.proposal.filing, next.proposal);
        next.proposal.filing.lease.until = now() + LEASE_MS;
      });
    };
    const alive = async () => {
      await save(() => {});
      if (plan.stage === "dropped" && !undo) throw LEASE_LOST;
      if (!(await reaches(plan.by, plan.project))) throw Object.assign(new Error("the project is not theirs to read"), { code: "project_access" });
    };
    try {
      await (undo ? filer.undo(plan, { state, save, alive }) : filer.run(plan, { state, save, alive }));
      await store.change(id, (next) => {
        delete next.proposal.filing.lease;
        delete next.proposal.filing.failed;
        delete next.proposal.refused;
        Object.assign(next.proposal, { tries: 0, notBefore: 0 });
        if (!undo) next.stage = "filed";
      });
    } catch (error) {
      if (error === LEASE_LOST) return;
      await failed(id, error, undo);
    }
  }

  /** Where it stopped and why, in words the person can act on. */
  async function failed(id, error, undo) {
    log({ level: "warn", msg: undo ? "a plan was not taken back" : "a plan was not filed", plan: id, step: error.step, error: error.message });
    const waits = error.state === "rate_limited" || error.code === "rate";
    const again = waits || error.state === "timeout" || error.state === "error" || (!error.state && !error.tool && !error.code);
    let stop = false;
    await store.change(id, (next) => {
      const { proposal } = next;
      delete proposal.filing?.lease;
      if (!again) return;
      proposal.tries = (proposal.tries ?? 0) + (waits ? 0 : 1);
      stop = proposal.tries > MAX_TRIES;
      proposal.notBefore = error.resetAt ?? now() + Math.min(MAX_RETRY_MS, 30_000 * 2 ** proposal.tries);
    });
    if (!again || stop) await stopFiling(id, error, undo);
  }

  async function stopFiling(id, error, undo) {
    const code = error.code ?? { needs_sign_in: "sign_in", no_access: "access", denied: "denied" }[error.state] ?? "tracker";
    const reason = plainText(error.message, 300) ?? "";
    const missing = { code, reason, ...(error.step ? { step: error.step } : {}), ...(error.card ? { card: error.card } : {}), ...(error.full ? { full: error.full } : {}) };
    if (undo) {
      const after = await store.change(id, (next) => {
        next.proposal.filing.undo.failed = missing;
      });
      return void stop(after, "filing");
    }
    await halt(id, code === "project_access" ? "access" : "filing", (next) => {
      if (next.proposal.filing) next.proposal.filing.failed = missing;
      // The tracker refused this card: said with its words, so that the person corrects it or leaves it out.
      if (error.tool && error.card && error.step === "card") next.proposal.refused = { card: error.card, reason };
    });
  }

  /** Starts what a plan's filing needs, unless this process is already at it. */
  function startFiling(id) {
    if (filings.has(id)) return;
    const run = work(id)
      .catch((error) => log({ level: "warn", msg: "a filing did not run", plan: id, error: error.message }))
      .finally(() => filings.delete(id));
    filings.set(id, run);
  }

  async function advance(id, held, published) {
    const before = await store.get(id);
    if (!before) return;
    if (isUndoing(before)) {
      if (!(before.proposal.notBefore > now())) startFiling(id);
      return;
    }
    const byId = await lookUp(before, held.byId);
    const adopt = await drawsHere(before, published);
    let plan = await store.change(id, (next) => {
      const answered = takeAnswers(next, byId);
      const drawn = takeDrawings(next, published, adopt);
      // A drawing published again moves on a plan its closing had stopped.
      const redrawn = next.halted === "drawing" && next.questions.some((question) => question.artifact && isOpen(question));
      if (redrawn) delete next.halted;
      return answered || drawn || redrawn;
    });
    if (!plan) return;
    if (plan.stage === "dropped") return void (await withdrawAll(plan));
    if (plan.halted) return;
    // A drawing closed with nobody's answer, the voice not told of it and nothing else to move the plan: it says so and
    // waits. Looked at every time, since a turn under way when it closed may end without a word of it.
    const unsaid = plan.questions.some((question) => question.lapsed && question.told === undefined);
    if (unsaid && !plan.wake && !plan.proposal && !plan.questions.some(isOpen) && !dueToGoOn(plan, now())) return void (await halt(id, "drawing"));
    const gone = await lost(plan);
    if (gone) return void (await abandon(plan, gone));
    if (plan.questions.some((each) => isOpen(each) && !each.artifact && !each.gate) || (plan.proposal && !plan.proposal.decision && !plan.proposal.gate)) {
      plan = await ensureGates(id, held);
    }
    if (plan.proposal?.decision === "create") {
      if (!(plan.proposal.notBefore > now())) startFiling(id);
      return;
    }
    if (dueToGoOn(plan, now())) plan = await claim(plan);
    if (plan.wake && plan.wake.state !== "failed") await deliver(plan);
  }

  /** The newest plan of this chat under way, of the project the chat is in. */
  const here = async (caller, conversationId) => (await store.find({ conversationId, by: caller.userId })).find((plan) => !isDone(plan) && plan.project === caller.project);

  /**
   * What a voice acts on: the person's own plan of this chat, or the one of theirs it names, which then goes on here. Only
   * from a chat of the plan's project.
   */
  async function mine(caller, conversationId, id) {
    const found = id ? await store.get(String(id)) : await here(caller, conversationId);
    if (!found || found.by !== caller.userId || found.project !== caller.project || !(await reaches(caller.userId, found.project))) {
      throw new PlanError(id ? "There is no such plan of yours in this project." : "This chat has no plan: start one with plan_start.", 404);
    }
    if (isDone(found)) throw new PlanError(`That plan is ${found.stage}: start another with plan_start.`, 409);
    const moves = Boolean(conversationId) && found.conversationId !== conversationId;
    if (!moves && !RESUMED_BY_WORK.has(found.halted)) return found;
    return locked(found.id, async () => {
      const plan = await store.get(found.id);
      if (moves) await cancelTurn(plan).catch((error) => log({ level: "warn", msg: "a turn waiting in a plan's old chat was not taken back", plan: plan.id, error: error.message }));
      return store.change(plan.id, (next) => {
        if (RESUMED_BY_WORK.has(next.halted)) delete next.halted;
        // The voice works on it here and reads, with what this call gives back, what was answered or closed: no turn is owed for that.
        for (const question of next.questions) if (question.told === undefined && (question.lapsed || (moves && (question.answeredAt !== undefined || question.skipped)))) question.told = next.round;
        if (!moves) return true;
        // A change asked and not made stays untold: the turn in the new chat carries it.
        next.conversationId = conversationId;
        next.voice = caller.voice ?? next.voice;
        next.wake = null;
        return true;
      });
    });
  }

  /** A plan of a project the person reads, theirs or not. */
  async function readable(caller, id) {
    const found = await store.get(String(id));
    if (!found || !(await reaches(caller.userId, found.project))) throw new PlanError("There is no such plan.", 404);
    return found;
  }

  async function own(caller, id) {
    const found = await readable(caller, id);
    if (found.by !== caller.userId) throw new PlanError("Only the person who started the plan can do that.", 403);
    return found;
  }

  const closed = () => new PlanError("The plan can no longer be changed.", 409, "closed");
  const undecided = (plan) => Boolean(plan.proposal) && !plan.proposal.decision && !isDone(plan);
  /** Also after the yes, once the tracker refused a card: what is not in it yet is theirs to correct. */
  const correctable = (plan) => undecided(plan) || (!isDone(plan) && plan.halted === "filing" && Boolean(plan.proposal?.refused));
  /** What was made can be taken back for a while after filing, or where filing stopped half way. */
  const undoable = (plan) => {
    const filing = plan.proposal?.filing;
    if (!filing || filing.undo) return false;
    if (plan.stage === "filed") return filing.undoUntil > now();
    /* A stopped one for as long, from its last write. */
    return plan.halted === "filing" && (Object.keys(filing.cards).length > 0 || Boolean(filing.page)) && (filing.writtenAt ?? 0) + UNDO_MS > now();
  };

  /** A change to the person's own proposal, on the plan as it is by then: a yes that landed in between closes it. */
  async function changeOwn(caller, id, allowed, apply) {
    if (!allowed(await own(caller, id))) throw closed();
    const after = await store.change(id, (next) => {
      if (!allowed(next)) throw closed();
      return apply(next);
    });
    return viewOf(after, caller.userId);
  }

  return {
    async start(caller, input, conversationId) {
      if (!caller.project) throw new PlanError("A plan lives in a project: ask the person to move this chat into one, then start it.");
      if (!conversationId) throw new PlanError("A plan is started from a chat.");
      if (!(await reaches(caller.userId, caller.project))) throw new PlanError("There is no such project.", 404);
      const already = await here(caller, conversationId);
      if (already) return already;
      const title = plainText(text(input.title, LIMITS.title), LIMITS.title);
      if (!title) throw new PlanError("A plan has a title.");
      return store.create({
        id: newPlanId(),
        project: caller.project,
        by: caller.userId,
        email: caller.email,
        voice: caller.voice ?? null,
        conversationId,
        title,
        goal: plainText(text(input.goal, LIMITS.goal), LIMITS.goal) ?? "",
        base: "reading",
        stage: "reading",
        findings: [],
        questions: [],
        drawings: [],
        proposal: null,
        round: 0,
        wake: null,
      });
    },

    async note(caller, input, conversationId) {
      const found = await mine(caller, conversationId, input.plan);
      const findings = input.findings === undefined ? [] : findingsOf(input.findings);
      if (input.stage !== undefined && input.stage !== "reading" && input.stage !== "drawing") throw new PlanError("stage is reading or drawing: the others follow from what the plan holds.");
      const dropped = Array.isArray(input.withdraw) ? input.withdraw.map(String) : [];
      if (!findings.length && !input.stage && !dropped.length) throw new PlanError("Give findings, a stage or questions to withdraw.");
      if (found.findings.length + findings.length > LIMITS.findings) throw new PlanError(`A plan holds at most ${LIMITS.findings} findings.`);
      const taken = [];
      for (const question of found.questions.filter((each) => dropped.includes(each.id) && isOpen(each) && !each.artifact)) {
        if (await withdraw(question.gate)) taken.push(question.id);
      }
      return store.change(found.id, (next) => {
        next.findings.push(...findings);
        if (input.stage) next.base = input.stage;
        for (const question of next.questions) if (taken.includes(question.id)) question.withdrawn = true;
      });
    },

    async ask(caller, input, conversationId) {
      const found = await mine(caller, conversationId, input.plan);
      const asked = questionsOf(input.questions);
      let refused = null;
      const after = await store.change(found.id, (next) => {
        const open = next.questions.filter(isOpen);
        // The same question asked again, as a model that retries does, is the one already open.
        const fresh = asked.filter((question) => !open.some((each) => each.text === question.text));
        refused = null;
        if (open.length + fresh.length > LIMITS.openQuestions) refused = `At most ${LIMITS.openQuestions} questions wait at once: ask only what changes the work.`;
        else if (next.questions.length + fresh.length > LIMITS.questions) refused = `A plan holds at most ${LIMITS.questions} questions.`;
        if (refused || !fresh.length) return false;
        let number = next.questions.filter((each) => !each.artifact).length;
        for (const [index, question] of fresh.entries()) {
          number += 1;
          // One push says them all.
          next.questions.push({ id: `q${number}`, ...question, ...(index === 0 ? { count: fresh.length } : { silent: true }) });
        }
        return true;
      });
      if (refused) throw new PlanError(refused);
      return ensureGates(after.id);
    },

    /** Cards of the project's board, read once for the plan: by words, by key, or the newest. */
    async board(caller, input, conversationId) {
      if (!readBoard) throw new PlanError("This installation reads no tracker for a plan.");
      // A search only reads: the plan is not moved here, no turn is taken back and no answer counts as told.
      // Without a plan too: a card the person dictates is looked up on the board before it is filed.
      const found = input.plan ? await own(caller, String(input.plan)) : await here(caller, conversationId);
      if (found ? found.project !== caller.project : input.plan || !caller.project || !(await reaches(caller.userId, caller.project))) {
        throw new PlanError("There is no board of this chat's project to search.", 404);
      }
      const { userId, email, voice } = caller;
      const board = await readBoard({ project: caller.project, identity: { userId, email, voice }, plan: found?.id ?? null, fresh: input.fresh === true || !found });
      const matches = searchBoard(board.cards, input);
      return { board, ...matches };
    },

    /**
     * Proposes the tree, or redoes a part of it by id. Answers `{ plan, kept, changed, compared }`: `kept` says what the
     * person had changed that the call would have, `compared` what was found on the board (`overlap.mjs`). A tree that
     * changed, or that would now go elsewhere, is put to the person again. `identity` is the call's signed one, for the
     * model that judges.
     */
    async propose(caller, input, conversationId, identity) {
      const found = await mine(caller, conversationId, input.plan);
      if (found.proposal?.decision) throw new PlanError("This plan's cards are already being created.", 409);
      const beside = text(input.beside, 60);
      const part = { ...input, ...(beside ? { beside } : {}), ...(found.proposal ? {} : { title: input.title ?? found.title }) };
      // Tried on the tree as it is, to refuse what is wrong before anything is asked or taken back.
      const tried = revise(found.proposal, part);
      // Before anything is taken back or written: it asks the tracker and a model, which takes seconds.
      const cards = tried.changed && overlaps ? toCompare(found.proposal, tried.proposal) : [];
      const others = tried.changed && overlaps && found.proposal ? tried.proposal.cards.filter((card) => !cards.includes(card) && !tried.proposal.created?.[card.id]) : [];
      const compared = tried.changed && overlaps ? await overlaps({ project: found.project, person: { userId: caller.userId, email: caller.email, voice: caller.voice }, plan: found.id, cards, others, since: found.proposal?.at, identity }) : null;
      // What the board holds is on the cards before the destination is looked at: a card written into one is not counted as new.
      if (compared) applyOverlaps(tried.proposal, compared);
      let target;
      try {
        target = await filer.inspect(found, tried.proposal, text(input.destination, 200) || found.proposal?.target?.name);
      } catch (error) {
        if (error.code === "beside" || error.code === "area") throw new PlanError(error.message);
        log({ level: "warn", msg: "a plan's tracker was not looked at", plan: found.id, error: error.message });
        throw new PlanError("The project's tracker could not be looked at just now: try again.", 502);
      }
      const moved = !sameTarget(found.proposal?.target, target);
      if (!tried.changed && !moved) return { plan: found, kept: tried.kept, changed: false };
      // A new version replaces the question still asked.
      if (found.proposal?.gate && !(await withdraw(found.proposal.gate))) throw new PlanError("The person has just answered the last proposal: read plan_status.", 409);
      let kept;
      await store.change(found.id, (next) => {
        if (next.proposal?.decision) throw new PlanError("This plan's cards are already being created.", 409);
        // Made on the tree as it is now, so that an edit landing meanwhile is kept.
        const result = revise(next.proposal, part);
        kept = result.kept;
        next.proposal = { ...result.proposal, created: result.proposal.created ?? {} };
        if (compared) applyOverlaps(next.proposal, compared);
        if (moved) {
          if (!result.changed) next.proposal.version += 1;
          if (next.proposal.target) next.proposal.targetChanged = next.proposal.version;
          next.proposal.target = target;
        }
        delete next.proposal.gate;
        return true;
      });
      return { plan: await ensureGates(found.id), kept, changed: true, compared };
    },

    /** One change of the person to their own proposal (`tree.mjs`, `editTree`). `edited` says whether it changed anything. */
    async edit(caller, id, change) {
      let edited = false;
      const view = await changeOwn(caller, id, correctable, (next) => (edited = editTree(next.proposal, change)));
      return { ...view, edited };
    },

    /** The person asks the voice to redo a part: it is told in the plan's chat, as an answer is. */
    async change(caller, id, input) {
      const asked = plainText(text(input?.text, LIMITS.request + 1), LIMITS.request + 1);
      if (!asked || asked.length > LIMITS.request) throw new PlanError(`Say what to change, in at most ${LIMITS.request} characters.`);
      return changeOwn(caller, id, undecided, (next) => {
        const card = next.proposal.cards.find((each) => each.id === input.card);
        if (input.card !== undefined && !card) throw new PlanError("That card is no longer in the plan.", 409, "gone");
        const requests = (next.requests ??= []);
        // The same words sent twice, as a double tap does, are asked once.
        if (requests.some((each) => each.told === undefined && each.text === asked && each.card === card?.id)) return false;
        if (requests.length >= LIMITS.requests) throw new PlanError("Too many changes were asked of this plan: say it in its chat.", 409);
        requests.push({ id: `r${requests.length + 1}`, text: asked, ...(card ? { card: card.id } : {}), at: now() });
        return true;
      });
    },

    /** Takes back the changes a stopped plan has not made: the tree stays as its person saw it, theirs to approve. */
    async keep(caller, id) {
      return changeOwn(caller, id, undecided, (next) => {
        const failed = next.wake?.state === "failed";
        if (!failed && !next.halted) throw new PlanError("A change you asked for is being made.", 409, "changing");
        next.requests = (next.requests ?? []).filter((each) => each.told !== undefined);
        // Answers the failed turn carried are still to be told: the plan stays stopped for those.
        if (failed && !next.questions.some((each) => each.answeredAt !== undefined && each.told === undefined)) next.wake = null;
        return true;
      });
    },

    /** A yes to the version of the proposal the person saw: a newer one is not approved by it. */
    async approve(caller, id, input) {
      const found = await own(caller, id);
      if (!found.proposal) throw closed();
      return locked(id, async () => {
        const before = await store.get(id);
        const target = before.proposal.target;
        /* What stood in the way may have been put right: looked at again before the yes is taken. */
        if (undecided(before) && (!target || target.unchecked || RECHECKED.has(target.blocked?.code))) {
          const now_ = await filer.inspect(before, before.proposal, target?.name).catch((error) => {
            log({ level: "warn", msg: "a plan's tracker was not looked at before a yes", plan: id, error: error.message });
            throw new PlanError("The project's tracker could not be looked at just now: try again.", 502, "unread");
          });
          /* A yes is given to a destination that was looked at, never to one still to be found out. */
          if (now_.unchecked) throw new PlanError("The project's tracker could not be looked at just now: try again.", 502, "unread");
          if (!sameTarget(target, now_) || target?.unchecked) {
            const after = await store.change(id, (next) => {
              if (!undecided(next)) return false;
              next.proposal.target = now_;
              if (sameTarget(target, now_)) return true;
              next.proposal.version += 1;
              next.proposal.targetChanged = next.proposal.version;
              return true;
            });
            // Elsewhere, or holding less, than what the person said yes to: they are shown it first.
            if (after.proposal.version !== input?.version) throw new PlanError("The plan changed since you looked: read it again.", 409, "changed");
          }
          if (now_.blocked) throw new PlanError("The tracker does not take this plan yet.", 409, "blocked");
        } else if (target?.blocked) {
          throw new PlanError("The tracker does not take this plan yet.", 409, "blocked");
        }
        let gate;
        const after = await store.change(id, (next) => {
          const { proposal } = next;
          // Said twice, as on two devices, it is one yes.
          if (proposal.decision === "create") return false;
          if (!undecided(next)) throw closed();
          if ((next.wake && next.wake.state !== "failed") || (next.requests ?? []).some((each) => each.told === undefined)) {
            throw new PlanError("A change you asked for is not made yet.", 409, "changing");
          }
          if (input?.version !== proposal.version) throw new PlanError("The plan changed since you looked: read it again.", 409, "changed");
          if (!writes(proposal)) throw new PlanError("There is no card to create.", 409, "empty");
          proposal.decision = "create";
          proposal.filing = newFiling(proposal.target, now());
          gate = proposal.gate;
          // Filing needs no chat and no turn: what had stopped the plan does not hold the cards back.
          delete next.halted;
          next.wake = null;
          return true;
        });
        await withdraw(gate);
        return viewOf(after, caller.userId);
      });
    },

    /** Takes back what filing made and nobody touched since; what stays is listed on the plan. */
    async undo(caller, id) {
      if (!undoable(await own(caller, id))) throw new PlanError("This plan can no longer be taken back.", 409, "closed");
      return locked(id, async () => {
        const after = await store.change(id, (next) => {
          if (!undoable(next)) return false;
          next.proposal.filing.undo = { at: now(), closed: [] };
          Object.assign(next.proposal, { tries: 0, notBefore: 0 });
          // A plan taken back half way is over.
          if (next.stage !== "filed") next.stage = "dropped";
          delete next.halted;
        });
        startFiling(id);
        return viewOf(after, caller.userId);
      });
    },

    /** The version the person has looked at: what the voice changes after it is marked. */
    async seen(caller, id, input) {
      const found = await own(caller, id);
      if (!found.proposal || !Number.isInteger(input?.version)) return viewOf(found, caller.userId);
      const after = await store.change(found.id, (next) => {
        const upTo = Math.min(input.version, next.proposal.version);
        if (upTo <= next.proposal.seen) return false;
        next.proposal.seen = upTo;
        return true;
      });
      return viewOf(after, caller.userId);
    },

    /** One plan of a project the person reads. */
    async one(caller, id) {
      return viewOf(await readable(caller, id), caller.userId);
    },

    /** A person's answers to erase: their plans, and the questions still out for them. */
    async erasePerson(userId) {
      readBoard?.erasePerson(userId);
      for (const plan of await store.find({ by: userId }, { all: true })) await withdrawAll(plan);
      return store.erasePerson(userId);
    },

    /**
     * A plan a voice asks about: the one it names, this chat's, or the list of those of this project. A chat reads only the
     * plans of the project it is in: what a plan found in a project's code stays there.
     */
    async status(caller, input, conversationId) {
      const bodies = Array.isArray(input.cards) ? input.cards.map(String) : [];
      if (input.plan) {
        const found = await readable(caller, input.plan);
        if (found.project !== caller.project) throw new PlanError("There is no such plan in this project.", 404);
        return { plan: viewOf(found, caller.userId, { bodies }) };
      }
      if (!caller.project || !(await reaches(caller.userId, caller.project))) return { plans: [] };
      const own = conversationId ? (await store.find({ conversationId, by: caller.userId })).find((plan) => plan.project === caller.project) : null;
      if (own) return { plan: viewOf(own, caller.userId, { bodies }) };
      const plans = await this.list(caller, { project: caller.project });
      return { plans: plans.map(({ id, title, stage, waitsFor, mine: yours }) => ({ id, title, stage, waitsFor, mine: yours })) };
    },

    /** The plans of a project the person reads, of one chat of theirs, or all they started. */
    async list(caller, { project, conversation }) {
      let found;
      if (conversation) found = await store.find({ conversationId: conversation, by: caller.userId });
      else if (project) found = (await reaches(caller.userId, project)) ? await store.find({ project }) : [];
      else found = await store.find({ by: caller.userId });
      if (!project) {
        const readableNow = new Set((await records.list(caller.userId)).map(({ id }) => id));
        found = found.filter((plan) => readableNow.has(plan.project));
      }
      // A list carries no card's body: a page reads the one plan it has open.
      return found.map((plan) => viewOf(plan, caller.userId, { bodies: [] }));
    },

    async drop(caller, id) {
      await own(caller, id);
      return locked(id, async () => {
        const found = await store.get(id);
        if (isDone(found)) return viewOf(found, caller.userId);
        if (found.proposal?.decision === "create" && !found.halted) throw new PlanError("Its cards are being created.", 409);
        try {
          await cancelTurn(found);
        } catch (error) {
          log({ level: "warn", msg: "a dropped plan's turn was not taken back", plan: id, error: error.message });
          throw new PlanError("The turn that was waiting could not be taken back: try again.", 502);
        }
        const after = await store.change(id, (next) => {
          next.stage = "dropped";
          next.wake = null;
          delete next.halted;
        });
        await withdrawAll(found);
        return viewOf(after, caller.userId);
      });
    },

    /** Goes on again after it stopped: a new round, the cards not yet created, or a taking back that stopped. */
    async retry(caller, id) {
      const found = await own(caller, id);
      const after = await store.change(found.id, (next) => {
        if (next.proposal?.filing?.undo?.failed) {
          delete next.proposal.filing.undo.failed;
          Object.assign(next.proposal, { tries: 0, notBefore: 0 });
          return true;
        }
        if (!next.halted && next.wake?.state !== "failed") return false;
        if (next.halted === "drawing") next.again = true;
        delete next.halted;
        probed.delete(next.id);
        next.wake = null;
        if (next.proposal) {
          Object.assign(next.proposal, { tries: 0, notBefore: 0 });
          delete next.proposal.refused;
          delete next.proposal.filing?.failed;
        }
        return true;
      });
      return viewOf(after, caller.userId);
    },

    /** Waits for the filings under way in this process. */
    async idle() {
      while (filings.size) await Promise.all(filings.values());
    },

    /** The service's tick: nothing here calls a model, and a plan nobody answered costs one look at its gates. */
    async tick() {
      const open = (await store.find({ done: false }, { all: true })).filter((plan) => !busy.has(plan.id));
      const held = await listGates();
      // A question of a plan that ended, or is gone, is no longer asked.
      for (const gate of held.byKey.values()) {
        if (open.some((plan) => plan.id === gate.form.plan.id)) continue;
        const plan = await store.get(gate.form.plan.id);
        if (!plan || isDone(plan)) await withdraw(gate.id);
      }
      if (!open.length) return;
      const published = await artifacts();
      for (const plan of open) {
        // One that names nobody moves for nobody.
        if (!ownerOf(plan.by)) continue;
        busy.add(plan.id);
        try {
          await advance(plan.id, held, published);
        } catch (error) {
          log({ level: "warn", msg: "a plan did not advance", plan: plan.id, error: error.message });
        } finally {
          busy.delete(plan.id);
        }
      }
    },
  };
}

// What happens to a plan (docs/servers/planning.md): a voice starts it in a project chat, records what it found, asks and
// proposes; the person answers in a question row or on an artifact; the tick takes each answer in once, and the plan goes on
// by itself in its chat. A yes to a proposal is filed by Vera Code's service. Every step is written down before it is done
// elsewhere, so a restart at any point does it again under the same names and nothing happens twice.
import { plainText } from "../../shared/question.mjs";
import { LIMITS, PlanError, cardsOf, dueToGoOn, findingsOf, isDone, isOpen, newPlanId, questionsOf, turnInput, viewOf } from "./plan.mjs";

const MAX_RETRY_MS = 3600_000;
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
 * @param {null | { check(email: string, beside: string, cards: object[]): Promise<string | null>, card(email: string, beside: string, key: string, card: object): Promise<string> }} [deps.filing]
 *   Vera Code's service (`code.mjs`), where the installation has it.
 * @param {(notice: { userId: string, title: string, text: string }) => void} [deps.notify]
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["planning"]} deps.strings
 */
export function createPlans({ store, records, gates, artifacts = async () => [], turn, filing = null, notify = () => {}, strings, now = Date.now, log = () => {} }) {
  const reaches = async (userId, project) => (await records.list(userId)).some(({ id }) => id === project);
  const busy = new Set();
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

  function gateOfProposal(plan) {
    const { title, cards } = plan.proposal;
    const options = [strings.create, strings.drop];
    const room = Math.floor(3400 / cards.length);
    return {
      // The cards follow the sentence: who reads only this text must see what they say yes to.
      question: [title, strings.createQuestion(cards.length), "", ...cards.map((card) => `- ${plainText(card.title, room) ?? "-"}`)].join("\n"),
      options,
      userId: plan.by,
      form: {
        about: {
          v: 1,
          kind: "plan",
          title: plainText(title, 200) ?? plan.id,
          facts: [{ type: "cards", titles: cards.map((card) => plainText(card.title, 200) ?? "-") }, factOf(plan)],
          links: [],
          answers: [{ value: options[0], label: options[0], consequence: "cards-created" }, { value: options[1], label: options[1], consequence: "nothing-created" }],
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
      if (gate === null || gate?.closed === "expired") {
        delete proposal.gate;
        changed = true;
      } else if (gate?.status === "resolved" && !gate.closed) {
        changed = true;
        // Anything but a yes leaves the tracker alone.
        proposal.decision = gate.resolution === gate.options[0] ? "create" : "drop";
        if (proposal.decision === "drop") plan.stage = "dropped";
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
        for (const question of next.questions) if (question.told === round) delete question.told;
      } else {
        if (next.wake.state === outcome.state) return false;
        next.wake.state = outcome.state;
      }
      return true;
    });
    if (failed && after) stop(after, after.wake.reason);
  }

  /** Stops a plan and says so once: nothing of it moves again until the person asks. */
  async function halt(id, reason) {
    const halted = await store.change(id, (next) => {
      next.halted = reason;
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

  /** The approved cards, one by one, each under a name of its own so that asking again makes no second one. */
  async function file(plan) {
    if (!(await reaches(plan.by, plan.project))) return halt(plan.id, "access");
    if (!filing) return halt(plan.id, "filing");
    const { beside, cards } = plan.proposal;
    for (const [index, card] of cards.entries()) {
      if (plan.proposal.created[index]) continue;
      try {
        const identifier = await filing.card(plan.email, beside, `${plan.id}/${index}`, card);
        plan = await store.change(plan.id, (next) => {
          next.proposal.created[index] = identifier;
        });
      } catch (error) {
        log({ level: "warn", msg: "a plan's card was not created", plan: plan.id, error: error.message });
        if (error.permanent) return halt(plan.id, "filing");
        await store.change(plan.id, (next) => {
          next.proposal.tries = (next.proposal.tries ?? 0) + 1;
          next.proposal.notBefore = now() + Math.min(MAX_RETRY_MS, 30_000 * 2 ** next.proposal.tries);
        });
        return;
      }
    }
    await store.change(plan.id, (next) => {
      next.stage = "filed";
    });
  }

  async function advance(id, held, published) {
    const before = await store.get(id);
    if (!before) return;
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
      if (!(plan.proposal.notBefore > now())) await file(plan);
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

    async propose(caller, input, conversationId) {
      if (!filing) throw new PlanError("This installation cannot file cards from a plan: write the plan in the project's pages instead.");
      const found = await mine(caller, conversationId, input.plan);
      if (found.proposal?.decision) throw new PlanError("This plan's cards are already being created.", 409);
      const cards = cardsOf(input.cards);
      const beside = text(input.beside, 60);
      if (!beside) throw new PlanError("Name in `beside` one of the person's delegated cards: the new ones take its team and project.");
      const refused = await filing.check(caller.email, beside, cards);
      if (refused) throw new PlanError(refused);
      // A new proposal replaces the one still asked.
      if (found.proposal?.gate && !(await withdraw(found.proposal.gate))) throw new PlanError("The person has just answered the last proposal: read plan_status.", 409);
      await store.change(found.id, (next) => {
        next.proposal = { title: plainText(text(input.title, LIMITS.title), LIMITS.title) ?? next.title, beside, cards, created: {} };
      });
      return ensureGates(found.id);
    },

    /** A person's answers to erase: their plans, and the questions still out for them. */
    async erasePerson(userId) {
      for (const plan of await store.find({ by: userId }, { all: true })) await withdrawAll(plan);
      return store.erasePerson(userId);
    },

    /**
     * A plan a voice asks about: the one it names, this chat's, or the list of those of this project. A chat reads only the
     * plans of the project it is in: what a plan found in a project's code stays there.
     */
    async status(caller, input, conversationId) {
      if (input.plan) {
        const found = await readable(caller, input.plan);
        if (found.project !== caller.project) throw new PlanError("There is no such plan in this project.", 404);
        return { plan: viewOf(found, caller.userId) };
      }
      if (!caller.project || !(await reaches(caller.userId, caller.project))) return { plans: [] };
      const own = conversationId ? (await store.find({ conversationId, by: caller.userId })).find((plan) => plan.project === caller.project) : null;
      if (own) return { plan: viewOf(own, caller.userId) };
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
      return found.map((plan) => viewOf(plan, caller.userId));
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

    /** Goes on again after it stopped: a new round, or the cards not yet created. */
    async retry(caller, id) {
      const found = await own(caller, id);
      const after = await store.change(found.id, (next) => {
        if (!next.halted && next.wake?.state !== "failed") return false;
        if (next.halted === "drawing") next.again = true;
        delete next.halted;
        probed.delete(next.id);
        next.wake = null;
        if (next.proposal) Object.assign(next.proposal, { tries: 0, notBefore: 0 });
        return true;
      });
      return viewOf(after, caller.userId);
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

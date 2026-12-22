// An artifact's questions as a record in the gate store (LOR-1550): one silent `ask` gate while the artifact asks, resolved with
// the answers when they are sent to the conversation (until then the page may still change them, so the manifest holds them), or
// cancelled when the artifact goes. A record that cannot be written changes nothing for the artifact.
import { resolutionOf } from "../../shared/question.mjs";

/** The artifact's questions in the MCP elicitation form schema. */
export function schemaOfArtifact(questions) {
  return {
    type: "object",
    properties: Object.fromEntries(questions.map((q) => [q.id, q.kind === "choice" ? { type: "string", title: q.text, enum: [...q.options] } : { type: "string", title: q.text, maxLength: 600 }])),
    required: questions.filter((q) => !q.optional).map((q) => q.id),
  };
}

/**
 * @param {object} deps
 * @param {Pick<ReturnType<import("../escalation/gate-store.mjs").createGateBroker>, "create"|"list"|"resolve">} deps.gates
 * @param {(error: Error) => void} [deps.log]
 */
export function createQuestionRecords({ gates, log = () => {} }) {
  async function settle(slug, answer) {
    const { gates: open } = await gates.list({ kind: "ask", status: "pending" });
    for (const gate of open.filter((each) => each.form?.source === "artifact" && each.form.slug === slug)) {
      await gates.resolve({ gateId: gate.id, resolution: resolutionOf(answer), answer });
    }
  }

  async function open(slug, questions, userId) {
    await settle(slug, { action: "cancel" });
    if (questions.length === 0) return;
    await gates.create({
      kind: "ask",
      question: questions.map((q) => q.text).join("\n"),
      userId: userId ?? null,
      silent: true,
      form: { requestedSchema: schemaOfArtifact(questions), source: "artifact", slug },
    });
  }

  const quietly = (write) => (...args) => write(...args).catch(log);
  return { open: quietly(open), settle: quietly(settle) };
}

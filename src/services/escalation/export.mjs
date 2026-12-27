// The questions waiting for a person, in their export (`../../erasure`): what was asked, never what was typed in answer.

/** @param {{ gates: { list: Function } }} deps */
export const escalationExporters = ({ gates }) => ({
  async questions({ userId }, out) {
    const waiting = (await gates.list({ userId, status: "pending" })).gates.map(({ kind, question, options, createdAt }) => ({ kind, question, options, createdAt }));
    if (waiting.length > 0) await out.json("questions/waiting.json", waiting);
  },
});

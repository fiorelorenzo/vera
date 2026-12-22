// The MCP tool surface over the projects. Answers are JSON text. Who is calling (the person, the voice and, in a project chat, the
// project) comes only from the head's signed identity header, never from an argument.
import { ProjectError } from "./store.mjs";

const ok = (value) => ({ isError: false, text: JSON.stringify(value, null, 2) });
const fail = (text) => ({ isError: true, text });
// A caller-supplied name echoed in an error is cut short, so a huge key cannot bloat the answer.
const echo = (value) => String(value).slice(0, 64);

export function createTools({ projects, authorize }) {
  const tools = [
    {
      name: "list_projects",
      description: "List the person's projects you can reach: id, name, what it is for and the project it sits under. A project holds the shared knowledge of a piece of work as Markdown pages.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async (_args, caller) => ok({ projects: (await projects.list(caller)).map(({ id, name, description, parentId }) => ({ id, name, description, parentId })) }),
    },
  ];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  async function call(name, args, ctx) {
    const tool = byName.get(name);
    if (!tool) return fail(`unknown tool: ${echo(name)}`);
    if (args === null || typeof args !== "object" || Array.isArray(args)) return fail("arguments must be an object");
    const unknown = Object.keys(args).filter((key) => !Object.hasOwn(tool.inputSchema.properties, key));
    if (unknown.length) return fail(`unknown argument(s) for ${name}: ${unknown.slice(0, 8).map(echo).join(", ")}`);
    const who = authorize(ctx?.headers ?? {});
    if (!who.ok) return fail(who.reason);
    // A tool call is a voice's: one that names none is refused, never read as the person with every project (that is `/v1` alone).
    if (!who.caller.voice) return fail("this identity names no voice: a tool call must carry the voice it is made through");
    try {
      return await tool.run(args, who.caller, ctx);
    } catch (error) {
      if (error instanceof ProjectError) return fail(error.message);
      throw error;
    }
  }

  return { definitions: tools.map(({ run: _run, ...definition }) => definition), call };
}

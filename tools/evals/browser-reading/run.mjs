// A run of the browser reading eval (docs/develop/evals-browser-reading.md): the invented pages on loopback, a real headless Chrome
// and the real chrome-devtools-mcp of the product's browser image, Vera's guard of this checkout in front of them, and a model
// that answers each question in a conversation and a tab of its own.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_IMAGE } from "../../../src/browsers/config.mjs";
import { browserPolicy } from "../../../src/services/escalation/browser-gate.mjs";
import { ReplayBudgetError, inputOf } from "../planning/replay/model.mjs";
import { answerOf, judge, summarise } from "./score.mjs";

const SHIM = join(import.meta.dirname, "../../../guard/mcp-shim.mjs");
const CHROME = "/opt/chrome-headless-shell/chrome-headless-shell";
const DEVTOOLS = "/opt/mcp/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js";
/** A question not finished after this many replies of the model is wrong. */
const MOST_TURNS = 8;
/**
 * Tools of the server the model is not given. A script and a screenshot read the page another way than the reading under test,
 * and would answer what a shorter reading lost. The rest neither read nor act on the page a question is about, and their
 * definitions would be paid for on every call.
 */
const NOT_GIVEN = /^(evaluate_script|take_screenshot|performance_|lighthouse_|take_heapsnapshot|list_network|get_network|list_console|get_console|get_css|emulate|resize_page|new_page|close_page|select_page|list_pages|navigate_page|keep_page|upload_file|drag|handle_dialog)/;

const SYSTEM = (pageId) =>
  `You use a web browser through tools. One tab is open for you, with pageId ${pageId}. Use the tools to read the page and to act on it, and do only what is asked. ` +
  "Work from the page that is open, without leaving it: do not follow a link. " +
  "An action whose tool answers without an error is done: do not read the page again to check it. When you are done, end your reply with one line `ANSWER: <value>` that holds nothing but the value asked for, or `ANSWER: done` when you were asked to do something.";

const listen = async (handler) => {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
};

/** The invented pages, with what was done on them (`did`) and what was asked of the site (`requested`) since each was last emptied. */
async function serveSite(pages) {
  const did = [];
  const requested = [];
  const site = await listen((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/did") {
        did.push(JSON.parse(body));
        return res.writeHead(204).end();
      }
      const { pathname } = new URL(req.url, "http://x");
      requested.push(pathname);
      const page = pages[pathname.slice(1)];
      res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      res.end(page?.html ?? "<title>Not found</title>");
    });
  });
  return { ...site, did, requested };
}

/** The escalation service and the broker as the shim sees them: every profile is up and every call is allowed. */
const serveServices = () =>
  listen((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("/policy") ? browserPolicy() : { ok: true, allowed: true, approved: true, gated: false }));
    });
  });

/**
 * A headless Chrome in a container of the browser image, on the host's loopback, and an MCP client of the shim in front of the
 * chrome-devtools-mcp of the same container. The model's tools are what the server lists through the shim, with the schemas it
 * gives, but for the ones in `NOT_GIVEN`.
 */
async function openBrowser(servicesOrigin, readingLimit) {
  const name = `vera-eval-reading-${process.pid}`;
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const remove = () => {
    try {
      docker("rm", "--force", name);
    } catch {
      // never started, or already gone
    }
  };
  // Also on the way out of an interrupted run.
  process.once("exit", remove);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(130));
  docker(
    "run", "--detach", "--rm", "--name", name, "--network", "host", "--memory", "2g", "--pull", "never", "--entrypoint", CHROME, DEFAULT_IMAGE,
    // Off the network but for the loopback addresses the eval serves.
    "--no-sandbox", "--disable-gpu", "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--window-size=1280,800",
    "--remote-debugging-port=0", "--user-data-dir=/tmp/profile", "about:blank",
  );
  let client;
  const close = async () => {
    await client?.close();
    remove();
  };
  try {
    let port;
    for (const until = Date.now() + 30_000; !port; await sleep(100)) {
      try {
        port = Number(docker("exec", name, "cat", "/tmp/profile/DevToolsActivePort").split("\n")[0]);
      } catch (error) {
        if (Date.now() > until) throw new Error(`Chrome did not name its debugging port: ${error.message}`);
      }
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SHIM, "--turn-tabs", "--", "docker", "exec", "--interactive", name, "node", DEVTOOLS, "--browserUrl", `http://127.0.0.1:${port}`, "--no-usage-statistics", "--no-performance-crux"],
      env: { ...process.env, ...(readingLimit ? { BROWSER_READING_LIMIT: String(readingLimit) } : {}), BROWSER_GATE_URL: `${servicesOrigin}/browser-gate`, BROWSER_BROKER_URL: `${servicesOrigin}/ensure`, BROWSER_INITIATOR: "person" },
      stderr: "ignore",
    });
    client = new Client({ name: "browser-reading", version: "0" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    return {
      tools: tools.filter((tool) => !NOT_GIVEN.test(tool.name)).map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.inputSchema })),
      call: (tool, args) => client.callTool({ name: tool, arguments: args }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A tool result as the model is sent it, and the characters of its text. */
function resultBlocks(result) {
  let chars = 0;
  const content = (result.content ?? []).map((part) => {
    if (part.type === "image") return { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } };
    const text = part.type === "text" ? part.text : JSON.stringify(part);
    chars += text.length;
    return { type: "text", text };
  });
  return { content: content.length ? content : [{ type: "text", text: "(no output)" }], chars };
}

/** One question, in a conversation and a tab of its own. */
async function ask(model, browser, site, question) {
  const opened = await browser.call("new_page", { url: `${site.origin}/${question.page}` });
  const text = opened.content.map((part) => part.text ?? "").join("\n");
  const pageId = Number(/^(\d+): .*\[selected\]/m.exec(text)?.[1]);
  if (!Number.isInteger(pageId)) throw new Error(`the page of ${question.id} did not open: ${text.slice(0, 400)}`);
  site.did.length = 0;
  site.requested.length = 0;
  const messages = [{ role: "user", content: question.ask }];
  const result = { id: question.id, page: question.page, kind: question.kind, right: false, answer: null, did: [], calls: 0, input: 0, output: 0, chars: 0, tools: [] };
  try {
    for (let turn = 0; turn < MOST_TURNS; turn += 1) {
      const said = await model.complete("reader", { system: SYSTEM(pageId), messages, tools: browser.tools, maxTokens: 2_000 });
      result.input += inputOf(said.usage);
      result.output += said.usage.output;
      const uses = said.content.filter((block) => block.type === "tool_use");
      if (!uses.length) {
        result.answer = answerOf(said.content.map((block) => block.text ?? "").join("\n"));
        break;
      }
      messages.push({ role: "assistant", content: said.content });
      const results = [];
      for (const use of uses) {
        const answered = await browser.call(use.name, use.input);
        const { content, chars } = resultBlocks(answered);
        result.calls += 1;
        result.chars += chars;
        result.tools.push(use.name);
        results.push({ type: "tool_result", tool_use_id: use.id, content, ...(answered.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
    // A beacon the last click sent may still be on its way.
    await sleep(200);
    result.did = [...site.did];
    Object.assign(result, judge(question, { ...result, requested: site.requested }));
    return result;
  } finally {
    await browser.call("close_page", { pageId });
  }
}

/**
 * Asks every question of `questions` and answers the run. A run that stops (its input tokens are spent, or anything else) keeps
 * what was asked and names the rest as `missing`, with the reason in `stopped`.
 * @param {{ model: ReturnType<typeof import("../planning/replay/model.mjs").createModel>, pages: Record<string, { html: string }>, questions: object[], onResult?: (result: object) => void }} deps
 */
export async function runEval({ model, pages, questions, readingLimit, onResult = () => {} }) {
  const results = [];
  let stopped = null;
  const site = await serveSite(pages);
  const services = await serveServices();
  let browser;
  try {
    browser = await openBrowser(services.origin, readingLimit);
    for (const question of questions) {
      const result = await ask(model, browser, site, question);
      results.push(result);
      onResult(result);
    }
  } catch (error) {
    stopped = error instanceof ReplayBudgetError ? error.message : String(error?.stack ?? error);
  } finally {
    await browser?.close();
    site.server.close();
    services.server.close();
  }
  return {
    model: model.models.reader,
    image: DEFAULT_IMAGE,
    at: new Date().toISOString(),
    stopped,
    missing: questions.slice(results.length).map((question) => question.id),
    summary: summarise(results),
    questions: results,
  };
}

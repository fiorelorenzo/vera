// Which skills and prompts describe a tool that is no longer what they say (docs/develop/skills.md, "When a tool changes under a skill").
//
// A skill or a prompt that names an argument a tool does not take, or a tool that is gone, costs the voice a failed call and the turns it spends working round it, and nothing else ever
// notices: the text still reads well. `veractl sync` has every server's current schemas in hand, so it compares them with every text the voices read. Three things are looked for:
//
//   call      an explicit call, `tool { a, b }` or `tool(a: 1)`: an argument the tool does not take, or a required one left out of a call written in full;
//   renamed   next to the tool's name, an argument written as a near miss of a real one (`sourceUrls` where the tool takes `sourceUrl`);
//   retired   something this installation saw on the tool before and the server has since dropped (an argument, a field of the declared result, the whole tool), or a result the product itself
//             changed (`CHANGED_RESULTS`), described next to the tool's name.
//
// It reports, and never stops a sync: a wrong line in a text is no reason to leave a tenant on yesterday's agents. The report names prompts and the product's and team's skills; a person's
// library is theirs alone and a sync's output is read by whoever may read Settings, so of those it says a number and leaves the list in a file only the host's operator reads.
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSkillScopes } from "./skills-scope.mjs";

/**
 * Results the product's own releases changed the shape of. No schema says what a tool answers in prose, so a release that changes it adds a line here, with what an old text says.
 * @type {{ tool: string, says: RegExp, now: string }[]}
 */
export const CHANGED_RESULTS = [
  { tool: "get_gmail_attachment_content", says: /\b(?:local|localhost|download(?:able)?) (?:link|url)\b|https?:\/\/(?:localhost|127\.0\.0\.1)/i, now: "it answers with a file of the conversation (`file_id`), not a link" },
  { tool: "get_drive_file_download_url", says: /\b(?:local|localhost) (?:link|url)\b|https?:\/\/(?:localhost|127\.0\.0\.1)/i, now: "it answers with a file of the conversation (`file_id`), not a link" },
];

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const properties = (schema) => (schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? Object.keys(schema.properties) : []);

/**
 * The part of a tool's schema a text can describe: `{ args, required, results, open }`. `open` is a tool that takes arguments its schema does not name.
 * @param {{ inputSchema?: object, outputSchema?: object }} tool
 */
export function contractOf(tool) {
  const input = tool.inputSchema ?? {};
  const open = Boolean(input.additionalProperties) || Boolean(input.anyOf || input.oneOf || input.allOf) || (properties(input).length === 0 && input.additionalProperties !== false);
  return { args: properties(input).sort(), required: Array.isArray(input.required) ? [...input.required].sort() : [], results: properties(tool.outputSchema).sort(), open };
}

/**
 * What to remember of the contracts for the next sync: the current ones, and what each tool had and lost. A server that could not be read keeps what was known of it, so an outage never
 * reads as every tool being gone.
 * @param {{ tools?: Record<string, object> }} before what the last sync remembered
 * @param {Record<string, { server: string, contract: ReturnType<typeof contractOf> }>} current by tool key
 * @param {Set<string>} readServers the servers whose tools were read in full
 * @param {Set<string>} [mountedServers] the servers the tenant still has; a tool of any other is forgotten
 */
export function rememberContracts(before, current, readServers, mountedServers = null) {
  const tools = {};
  for (const [key, old] of Object.entries(before?.tools ?? {})) {
    if (current[key]) continue;
    if (mountedServers && !mountedServers.has(old.server)) continue;
    tools[key] = readServers.has(old.server) ? { ...old, gone: true } : old;
  }
  for (const [key, { server, contract }] of Object.entries(current)) {
    const old = before?.tools?.[key];
    const lost = (now, was, kept) => [...new Set([...(kept ?? []), ...(was ?? [])])].filter((name) => !now.includes(name)).sort();
    tools[key] = { server, ...contract, lostArgs: lost(contract.args, old?.args, old?.lostArgs), lostResults: lost(contract.results, old?.results, old?.lostResults) };
  }
  return { tools };
}

/** The paragraphs of a text with the line each starts on; a list item, a table row and a heading are paragraphs of their own, so one line's tool is not read into the next's. */
function paragraphs(text) {
  const out = [];
  let open = null;
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") {
      open = null;
      return;
    }
    if (!open || /^\s*(?:[-*+]|\d+[.)]|\||#{1,6}\s)/.test(line)) {
      open = { line: i + 1, text: line };
      out.push(open);
    } else open.text += `\n${line}`;
  });
  return out;
}

const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (name) => new RegExp(`(?<![A-Za-z0-9_])${escaped(name)}(?![A-Za-z0-9_])`);
// One is the other's plural. A difference of case or underscores alone is left alone: `messageId` beside a tool that takes `message_id` is usually a field of its answer.
const near = (a, b) => a === `${b}s` || b === `${a}s`;

/** The top-level names of an argument list written after a tool's name, and whether the list is written in full (no ellipsis, no optional mark). Null when it is not a list of names. */
export function writtenArguments(list) {
  const names = [];
  let depth = 0;
  let quote = null;
  let part = "";
  const parts = [];
  for (const c of list) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      if (part.trim() !== "" || depth > 0) quote = c;
    } else if ("{[(<".includes(c)) depth++;
    else if ("}])>".includes(c)) depth--;
    if (c === "," && depth === 0 && !quote) {
      parts.push(part);
      part = "";
    } else part += c;
  }
  parts.push(part);
  let full = true;
  for (const raw of parts) {
    const text = raw.trim();
    if (text === "") continue;
    if (/^(?:\.{3}|…)/.test(text)) {
      full = false;
      continue;
    }
    const m = /^["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?(\?)?\s*(?:[:=]|$)/.exec(text);
    if (!m) return null;
    if (m[2] || /…|\.{3}/.test(text)) full = m[2] ? full : false;
    names.push(m[1]);
  }
  return names.length ? { names, full } : null;
}

/** The balanced `{...}` or `(...)` that follows position `at` in the same code span, without its brackets; null when there is none (after a closing backtick it is what the tool answers). */
function listAfter(text, at) {
  const lead = /^\s?([{(])/.exec(text.slice(at));
  if (!lead) return null;
  const start = at + lead[0].length;
  let depth = 1;
  for (let i = start; i < text.length && i < start + 2000; i++) {
    if ("{(".includes(text[i])) depth++;
    else if ("})".includes(text[i]) && --depth === 0) return { open: lead[1], body: text.slice(start, i) };
  }
  return null;
}

/**
 * The problems of one text against the remembered contracts.
 * @param {{ where: string, text: string }} source
 * @param {ReturnType<typeof rememberContracts>} memory
 * @returns {{ where: string, line: number, tool: string, problem: string }[]}
 */
export function contractProblems({ where, text }, memory) {
  const byName = new Map();
  for (const [key, tool] of Object.entries(memory.tools)) {
    const name = key.slice(0, key.lastIndexOf("_mcp_"));
    // A name of plain words (`run`, `list`) is prose far more often than a tool, so only its full key counts.
    for (const alias of /[_A-Z]/.test(name) ? [key, name] : [key]) byName.set(alias, [...(byName.get(alias) ?? []), { key, ...tool }]);
  }
  const found = [];
  const seen = new Set();
  for (const p of paragraphs(text)) {
    const named = [...new Set(p.text.match(/[A-Za-z_][A-Za-z0-9_-]*/g) ?? [])].flatMap((w) => {
      const same = byName.get(w);
      return same ? [{ name: w, same }] : [];
    });
    const say = (tool, problem) => {
      const id = `${p.line} ${tool} ${problem}`;
      if (!seen.has(id)) found.push({ where, line: p.line, tool, problem });
      seen.add(id);
    };
    const identifiers = new Set((p.text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((w) => /[_A-Z]/.test(w.slice(1)) && !/^[A-Z]+s?$/.test(w)));
    // An argument of any tool this paragraph names is that tool's, not a mistake about another one.
    const spoken = new Set(named.flatMap(({ same }) => same.flatMap((t) => (t.gone ? [] : [...t.args, ...t.results]))));
    for (const { name, same } of named) {
      const at = word(name).exec(p.text);
      if (!at) continue; // part of a longer word (`2find_files`)
      const live = same.filter((t) => !t.gone);
      if (live.length === 0) {
        say(name, "the tool is gone from its server");
        continue;
      }
      // The same name on two servers (two mailboxes, two browsers) is described rightly when any of them is what the text says.
      const every = (test) => live.every(test);
      const list = listAfter(p.text, at.index + name.length);
      const written = list ? writtenArguments(list.body) : null;
      // `tool (a remark)` is prose: a parenthesis counts as a call only when it assigns something.
      if (written && (list.open === "{" || /[:=]/.test(list.body))) {
        for (const arg of written.names) if (every((t) => !t.open && !t.args.includes(arg))) say(name, `it takes no \`${arg}\``);
        const missing = live.map((t) => t.required.filter((arg) => !written.names.includes(arg)));
        if (written.full && missing.every((m) => m.length > 0)) say(name, `the call leaves out ${missing[0].map((m) => `\`${m}\``).join(", ")}, which it requires`);
      }
      for (const id of identifiers) {
        if (spoken.has(id) || !IDENTIFIER.test(id)) continue;
        if (every((t) => t.lostArgs?.includes(id))) say(name, `it no longer takes \`${id}\``);
        else if (every((t) => t.lostResults?.includes(id))) say(name, `its result no longer has \`${id}\``);
        else {
          const meant = live.map((t) => t.args.find((arg) => near(arg, id))).find(Boolean);
          if (meant && every((t) => !t.open && t.args.some((arg) => near(arg, id)))) say(name, `it takes \`${meant}\`, not \`${id}\``);
        }
      }
      for (const change of CHANGED_RESULTS) {
        const says = change.tool === name || name.startsWith(`${change.tool}_mcp_`) ? change.says.exec(p.text) : null;
        // "not a link" is a text that knows.
        if (says && !/\bnot (?:as )?an? $/i.test(p.text.slice(0, says.index))) say(name, change.now);
      }
    }
  }
  return found;
}

const directories = (dir) => (existsSync(dir) ? readdirSync(dir).filter((entry) => statSync(join(dir, entry)).isDirectory()).sort() : []);

/** The Markdown of every skill under `root` (`<root>/<name>/SKILL.md` and its references), each named `<label>/<name>[/references/<file>]`. */
export function skillTexts(root, label) {
  return directories(root).flatMap((name) => {
    const refs = join(root, name, "references");
    const files = [["SKILL.md", ""], ...(existsSync(refs) ? readdirSync(refs).filter((f) => f.endsWith(".md")).sort().map((f) => [join("references", f), `/references/${f}`]) : [])];
    return files.filter(([file]) => existsSync(join(root, name, file))).map(([file, shown]) => ({ where: `${label}/${name}${shown}`, text: readFileSync(join(root, name, file), "utf8") }));
  });
}

/** The library skills of one person that some voice gets. One given to coding agents alone is left out: on a person's machine a connector answers for itself, not through the head. */
function voiceSkillTexts(root, label) {
  const given = new Set(readSkillScopes(root).filter((skill) => skill.voices.length > 0).map((skill) => skill.name));
  return skillTexts(root, label).filter((t) => given.has(t.where.slice(label.length + 1).split("/")[0]));
}

/** Every skill a voice of this installation may be given: the product's own trees, the team's, and each person's library. */
export function installationSkillTexts({ productDir, skillsDir }) {
  const product = ["shared", "head"].flatMap((tree) => skillTexts(join(productDir, tree), `product skill ${tree}`));
  if (!skillsDir) return product;
  const people = join(skillsDir, "people");
  return [...product, ...skillTexts(join(skillsDir, "team"), "team skill"), ...directories(people).flatMap((key) => voiceSkillTexts(join(people, key, "skills"), `library skill ${key}`).map((t) => ({ ...t, person: key })))];
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {}; // none yet, or a broken one: what tools had before is forgotten, and the current schemas are compared all the same
  }
};
const replaceFile = (file, value) => {
  writeFileSync(`${file}.new`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
};

/**
 * The whole check of a sync, which reads the texts, says what it found through `warn` and `log`, and with `write` keeps the contracts for the next one. It never throws.
 * @param {{ tools: Record<string, { server: string, contract: object }>, servers: string[], prompts: { where: string, text: string }[], productDir: string, skillsDir: string|null, stateFile: string, write: boolean, warn?: (line: string) => void, log?: (line: string) => void }} options
 */
export function reportToolContracts({ tools, servers, prompts, productDir, skillsDir, stateFile, write, warn = console.warn, log = console.log }) {
  try {
    const contracts = rememberContracts(readJson(stateFile), tools, new Set(Object.values(tools).map((t) => t.server)), new Set(servers));
    const skills = installationSkillTexts({ productDir, skillsDir });
    // One surface section is in every voice's prompt, so the same problem is said once, for the first voice that has it.
    const said = new Set();
    const inPrompts = prompts.flatMap((source) => contractProblems(source, contracts)).filter((p) => !said.has(`${p.tool} ${p.problem}`) && said.add(`${p.tool} ${p.problem}`));
    const shared = [...inPrompts, ...skills.filter((s) => !s.person).flatMap((source) => contractProblems(source, contracts))];
    const personal = skills.filter((s) => s.person).flatMap((source) => contractProblems(source, contracts));
    for (const p of shared) warn(`warning: ${p.where}, line ${p.line}: describes ${p.tool} as it no longer is: ${p.problem}`);
    if (write) replaceFile(stateFile, { ...contracts, problems: [...shared, ...personal] });
    if (personal.length) warn(`warning: ${personal.length} line(s) of people's own library skills describe a tool as it no longer is${write ? `, listed under "problems" in ${stateFile}` : ""}`);
    log(`tool contracts: ${prompts.length} prompts and ${skills.length} skill files checked against ${Object.keys(tools).length} tools, ${shared.length + personal.length} to correct`);
  } catch (err) {
    warn(`warning: the skills and prompts were not checked against the tools: ${err.message}`);
  }
}

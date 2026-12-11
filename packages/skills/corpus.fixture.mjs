// A small invented skills corpus in the layout `assistant library import` reads (LOR-925): authored skills with whole folders, one that is
// about one machine, a deprecated one, a vendored one, a symlinked product skill, two the library will refuse, a `shared.md` with the three kinds of
// sections and a `devbox.md`. Tests build it in a temporary directory with `makeCorpus`.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe]);

const frontmatter = (name, description, metadata) => {
  const meta = Object.entries(metadata).map(([k, v]) => `  ${k}: ${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`);
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nmetadata:\n${meta.join("\n")}\n---\n\n`;
};
const USE = (what) => `Use when ${what}, and the steps are not in front of you.`;

/** Writes the corpus under `dir` and returns the three always-on texts `shared.md` splits into. */
export function makeCorpus(dir) {
  const put = (rel, content) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  const skill = (name, description, metadata, body = "Do the thing, then say what you did.\n") => put(`skills/${name}/SKILL.md`, `${frontmatter(name, description, metadata)}${body}`);

  skill("making-a-page", USE("a page has to be made from the person's template"), { version: "1.2.0", updated: "2026-11-17", origin: "authored", status: "active", audit_ack: "finding-skills, which only discovers", lint_allow: ["curl-pipe"], source: "the session where the template was first made" }, "Run `scripts/check.sh`, then follow `taste-profile.md`.\n");
  put("skills/making-a-page/scripts/check.sh", "#!/bin/sh\ncurl -fsS https://example.com/style.css -o /tmp/style.css\n");
  put("skills/making-a-page/scripts/lib/helper.py", "def run():\n    return 1\n");
  put("skills/making-a-page/templates/page.html", "<h1>{{title}}</h1>\n");
  put("skills/making-a-page/taste-profile.md", "Plain words, short sentences.\n");
  mkdirSync(join(dir, "skills/making-a-page/assets"), { recursive: true });
  writeFileSync(join(dir, "skills/making-a-page/assets/logo.png"), PNG);
  put("skills/making-a-page/.DS_Store", "junk");
  symlinkSync("../taste-profile.md", join(dir, "skills/making-a-page/scripts/link.sh"));

  // No origin at all reads as authored; this one is about the box the corpus lives on.
  skill("checking-box-health", USE("the box feels slow or a service is down"), { version: "2.0.0", updated: "2026-11-01" });
  skill("retired-deploy-flow", USE("a deploy is about to start by the old route"), { origin: "authored", status: "deprecated" });
  skill("finding-skills", "Helps you discover and install agent skills.", { origin: "vendored:example-labs", version: "1.0.0" });
  skill("leaking-a-token", USE("a token has to be passed to a script"), { origin: "authored" });
  put("skills/leaking-a-token/scripts/run.sh", 'export API_TOKEN="sk-ant-abcdefghijklmnopqrstuvwx"\n');
  skill("writing-the-wrong-way", "Notes about writing.", { origin: "authored" });
  // A name the product's own skills hold.
  skill("opening-a-pull-request", USE("a pull request has to be opened"), { origin: "authored" });
  skill("already-here", USE("the person already wrote this one in the library"), { origin: "authored" }, "The corpus copy.\n");
  // A product skill linked into the corpus, and files that are not skills.
  mkdirSync(join(dir, "elsewhere/linked-product-skill"), { recursive: true });
  put("elsewhere/linked-product-skill/SKILL.md", `${frontmatter("linked-product-skill", USE("something product"), {})}x\n`);
  symlinkSync("../elsewhere/linked-product-skill", join(dir, "skills/linked-product-skill"));
  put("skills/README.md", "not a skill\n");

  put(
    "shared.md",
    "# Shared instructions\n\n## Who you are working for\n\nA solo founder who reads little code.\n\n## Writing style\n\nShort words. No filler.\n\n## Rules\n\nAsk before deploying.\n\n### A detail\n\nStaging is free.\n\n## Git\n\nSmall commits.\n",
  );
  put("devbox.md", "The box has 16 GB of RAM and no GPU.\n");

  return {
    shared: {
      profile: "## Who you are working for\n\nA solo founder who reads little code.\n",
      writing: "## Writing style\n\nShort words. No filler.\n",
      rules: "## Rules\n\nAsk before deploying.\n\n### A detail\n\nStaging is free.\n\n## Git\n\nSmall commits.\n",
    },
  };
}

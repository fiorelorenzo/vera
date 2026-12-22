// The ranking script of skills/head/answering-from-a-long-pdf, run on a generated 300-page PDF:
// the answer is on page 212 only, and the script must print that page first among its best.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsBinary } from "../../deploy/test-sandbox/prerequisites.mjs";

const skill = readFileSync(new URL("../../skills/head/answering-from-a-long-pdf/SKILL.md", import.meta.url), "utf8");
const script = skill.match(/```python\n([\s\S]*?)```/)[1];

// A minimal PDF: one Helvetica line per page.
function pdf(lines) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${lines.map((_, i) => `${5 + 2 * i} 0 R`).join(" ")}] /Count ${lines.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", ""];
  lines.forEach((l, i) => {
    const s = `BT /F1 12 Tf 50 700 Td (${l}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${6 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  let out = "%PDF-1.4\n"; const off = [];
  objs.forEach((o, i) => { if (i === 3) { off.push(0); return; } off.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => (o ? `${String(o).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n")).join("");
  return out + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
}

// The eval scenario's model is scripted and its sandbox is a double, so what it sends is run here for real.
const scenario = JSON.parse(readFileSync(new URL("../../tools/evals/scenarios-det/sandbox-long-pdf.json", import.meta.url), "utf8"));
const TERMS = '["quarantine period", "alarm threshold"]';

test("the eval scenario sends the skill's own script, with the question's words and its file", () => {
  assert.equal(scenario.expect.mcpCalls[0].arguments.code, script.replace('["term one", "term two"]', TERMS).replace("docs/name.pdf", "docs/manual.pdf"));
});

test("the skill's ranking script puts page 212 of 300 first for a question only it answers", { skip: needsBinary("pdftotext") || needsBinary("python3") }, () => {
  const dir = mkdtempSync(join(tmpdir(), "long-pdf-"));
  try {
    const lines = Array.from({ length: 300 }, (_, i) => `Section ${i + 1} general operating notes and the usual schedule of the facility`);
    lines[211] = "Section 212 the refrigerator alarm threshold is 8 degrees and the quarantine period is 14 days";
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/manual.pdf"), pdf(lines));
    const r = spawnSync("python3", ["-c", scenario.expect.mcpCalls[0].arguments.code], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^300 pages; 300 with text/);
    assert.match(r.stdout, /--- page 212 /);
    assert.doesNotMatch(r.stdout, /--- page 211 /);
    assert.match(r.stdout, /quarantine period is 14 days/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

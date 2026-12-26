/**
 * TENANT-ONLY. The report of a `repo_research` call (`src/services/code-reader/report.mjs`): Markdown under a `## ` title, with its
 * claims cited as `path:line` in code marks, which the answer's readings make links of (`CodeSources.tsx`).
 */
import { toolResultText } from 'librechat-data-provider';

export type CodeReportData = { kind: 'codeReport'; body: string };

/** What the report says to the model alone, after it. */
const FOR_THE_MODEL = /\n\nIn a plan, call plan_note once with research: [\s\S]*$/;

export function parseCodeReport(output: string): CodeReportData | null {
  /** The title says the question again, which the call's own row above already does. */
  const [, body] = /^## [^\n]+\n\n([\s\S]+)$/.exec(toolResultText(output)) ?? [];
  return body === undefined ? null : { kind: 'codeReport', body: body.replace(FOR_THE_MODEL, '') };
}

// The one report of a research run, written by code from what the readers recorded: no model writes it, so nothing is in it that was not
// checked or said to be unchecked. A claim is a model's sentence about a repository nobody has to trust, so it is made one line that can
// hold no link, picture or markup.

/** Written as a character reference: the head's Markdown reads `\[`, `\]` and `\(` as the start and end of a formula. */
const REFERENCE = Object.freeze({ "[": "&#91;", "]": "&#93;", "\\": "&#92;" });

/**
 * A repository's or a model's words as inert Markdown on one line. No mark of theirs survives as markup: where a code span begins and
 * ends is not something to guess at (three backticks before an image are text, and the image is real), so backticks go, and everything
 * else that could open a link, a picture, HTML, a reference, an entity or a formula is escaped. What the reader turns into a link by
 * itself from the decoded text (an address, `www.`, a mail address) is broken apart.
 */
export function plain(text) {
  return (
    String(text)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
      .replaceAll("`", "")
      .trim()
      .replaceAll("://", "[:]//")
      .replace(/www\./gi, "www[.]")
      .replace(/@(?=[\w-]+\.)/g, "[@]")
      .replace(/[\\*_[\]<>!|#~$^&]/g, (mark) => REFERENCE[mark] ?? `\\${mark}`)
      .replace(/^[-+=]/, "\\$&")
      .replace(/^(\d{1,9})([.)])/, "$1\\$2")
  );
}

/** `path:from-to` as the head links it (`client/src/utils/codeCalls.ts`), with the repository when the run read several. */
function citation({ repository, path, from, to }, several) {
  const spot = `${several ? `${repository}:` : ""}${path}:${from}${to > from ? `-${to}` : ""}`;
  // A file name may hold anything git allows: one that would leave its code span is written as words.
  // eslint-disable-next-line no-control-regex
  return /[`\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(spot) ? plain(spot) : `\`${spot}\``;
}

/**
 * @param {Awaited<ReturnType<import("./research.mjs").runCodeResearch>>} result
 * @param {object} options
 * @param {object} options.words `chatStrings(...).codeResearch`
 * @param {string} options.question
 * @param {{ name: string, commit: string, branch: string }[]} options.repositories what was read, at which commit.
 * @param {string[]} [options.skipped] what was not read at all, one sentence each.
 * @param {boolean} [options.plan] the money is what a plan's tokens would have cost.
 */
export function reportMarkdown(result, { words, question, repositories, skipped = [], plan = false }) {
  const several = repositories.length > 1;
  const short = question.replace(/\s+/g, " ").trim();
  const out = [
    `## ${words.title}: ${plain(short.length > 160 ? `${short.slice(0, 160)}…` : short)}`,
    `> ${words.data}`,
    `${words.readAt} ${repositories.map((each) => `${each.name}@${each.commit.slice(0, 10)} (${plain(each.branch)})`).join(" · ")}`,
  ];
  for (const reader of result.readers) {
    out.push(`### ${plain(reader.topic)}`);
    out.push(
      reader.claims.length
        ? reader.claims.map((claim) => `- ${plain(claim.claim)} ${citation(claim, several)}${claim.checked ? "" : ` _(${words.unchecked})_`}`).join("\n")
        : words.nothing,
    );
  }
  // What code searched for and did not find apart from what a reader only says is missing, which nothing checked.
  if (result.notFound.length) {
    out.push(`### ${words.notFound}`, result.notFound.map((each) => `- ${words.searched(plain(each.query), each.repository)}`).join("\n"));
  }
  if (result.said.length) {
    out.push(`### ${words.said}`, result.said.map((each) => `- ${plain(each)}`).join("\n"));
  }
  const left = [
    ...result.readers.filter((each) => each.stop).map((each) => words.stopped(plain(each.topic), words.stops[each.stop])),
    ...(result.dropped ? [words.dropped(result.dropped)] : []),
    ...(result.over ? [words.over(result.over)] : []),
    ...(result.refused ? [words.refused(result.refused)] : []),
    ...skipped.map(plain),
    ...result.leftOut.slice(0, 8).map(plain),
  ];
  if (left.length) out.push(`### ${words.leftOut}`, left.map((each) => `- ${each}`).join("\n"));
  out.push("---", words.cost({ readers: result.readers.length, calls: result.calls, tokens: result.tokens, usd: result.usd, plan, seconds: Math.round(result.elapsedMs / 1000) }));
  return out.join("\n\n");
}

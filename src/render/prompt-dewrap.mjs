// Undo the corpus's hard wrap, for prompt rendering only. Moved from
// a stdin CLI filter in the corpus into a plain export (LOR-367):
// its only caller is `render-prompt.mjs`, in the same package, so it no longer needs a process
// boundary of its own.
//
// `shared.md`, the profile files and the voice files are wrapped at ~95 columns because they are
// files a human reads and diffs. That wrap is meaningless to a model and actively harmful in a
// system prompt: a sentence arrives split across four lines, so every clause boundary looks
// like a paragraph boundary, and a rule reads as five fragments rather than one instruction.
// The files stay wrapped; the prompt does not.
//
// What a newline means is decided by what follows it, so only three things are joined:
// a paragraph continuation, a list-item continuation, and a table-less block of prose. These
// keep their newlines, because in each the line break carries meaning:
//
//   - a blank line (paragraph boundary)
//   - a fenced code block, verbatim between the fences
//   - a markdown table row, a heading, a `=== BLOCK n ===` marker, a horizontal rule, an `<!-- assistant:... -->` marker
//     (the head's per-person rules, LOR-920)
//   - the first line of a list item, so a list stays a list

// A line that must start its own output line, whatever came before it.
const STANDALONE =
  /^(?:\s*$|#{1,6}\s|===|---\s*$|\*\*\*\s*$|\||>\s|```|\s*[-*+]\s|\s*\d+[.)]\s|<!-- \/?assistant:(?:rules|profile) -->$)/;

/**
 * Joins wrapped prose in `src` back into single lines; lossless on whitespace otherwise (a
 * pure function taking a string instead of the original script's stdin read).
 *
 * @param {string} src
 * @returns {string}
 */
export function dewrap(src) {
  const lines = src.split("\n");

  // A continuation is a non-empty line that is not standalone. Indented prose under a list
  // item qualifies, which is exactly the case the corpus produces most.
  const out = [];
  let inFence = false;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");

    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }

    if (STANDALONE.test(line)) {
      out.push(line);
      continue;
    }

    // Join onto the previous line when that line is itself joinable: prose, or a list item and
    // its continuation. Never join onto a blank line, a fence, a heading, a table row or a rule.
    const prev = out.length ? out[out.length - 1] : null;
    const prevJoinable =
      prev !== null &&
      prev.trim() !== "" &&
      !/^\s*```/.test(prev) &&
      !/^#{1,6}\s/.test(prev) &&
      !/^===/.test(prev) &&
      !/^<!-- \/?assistant:(?:rules|profile) -->$/.test(prev) &&
      !/^\|/.test(prev) &&
      !/^(?:---|\*\*\*)\s*$/.test(prev);

    if (prevJoinable) {
      // A line ending in two spaces is a markdown hard break and is the one wrap the author
      // meant; keep it, and keep the break with it.
      if (/ {2}$/.test(raw)) {
        out.push(line);
      } else {
        out[out.length - 1] = `${prev} ${line.trim()}`;
      }
    } else {
      out.push(line);
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

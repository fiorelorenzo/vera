// Test-only: the observer's reading of a `list_pages` answer (id -> { url, selected }). The shim itself never reads a
// listing this loosely; `parsePagesAgainst` in secret-tools.mjs is the guard's, and it checks against the debugging port.
export function looseListing(text) {
  const pages = new Map();
  let inPages = false;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("## ")) {
      inPages = line === "## Pages";
      continue;
    }
    const m = inPages ? /^(\d+): (.*)$/.exec(line) : null;
    if (!m) continue;
    let rest = m[2].replace(/ isolatedContext=\S+$/, "");
    const selected = rest.endsWith(" [selected]");
    if (selected) rest = rest.slice(0, -" [selected]".length);
    const open = rest.lastIndexOf(" (");
    pages.set(Number(m[1]), { url: open >= 0 && rest.endsWith(")") ? rest.slice(open + 2, -1) : rest, selected });
  }
  return pages;
}

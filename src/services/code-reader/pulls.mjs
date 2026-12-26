// A pull request as GitHub tells it: its title, text and changed files. Asked with the read token of one linked repository, and bounded
// like a commit's changes (`read.mjs`). Only the files of the linked folder are said.
import { CodeReaderError } from "./errors.mjs";
import { READ_LIMITS } from "./read.mjs";

const PAGE = 100;
const PAGES = 3;
const TIMEOUT_MS = 20_000;

/** @param {{ api?: string, fetch?: typeof fetch }} [deps] */
export function createPulls({ api = "https://api.github.com", fetch: send = fetch } = {}) {
  async function get(path, token) {
    let res;
    try {
      res = await send(`${api}${path}`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "vera-code-reader" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) return await res.json();
    } catch {
      throw new CodeReaderError("unavailable", "GitHub could not be asked about that pull request: try again");
    }
    if (res.status === 404) throw new CodeReaderError("not_found", "there is no such pull request");
    throw new CodeReaderError("unavailable", "GitHub did not answer about that pull request: try again");
  }

  /** `{ fullName, token, folder }` is the reader's grant; `path` narrows to a file or a folder of it. */
  return async function pull({ fullName, token, folder, path }, number) {
    const base = `/repos/${fullName}/pulls/${number}`;
    const about = await get(base, token);
    const under = (name, dir) => !dir || name === dir || name.startsWith(`${dir}/`);
    const files = [];
    let left = 0;
    let room = READ_LIMITS.patchChars;
    let cutShort = 0;
    let outside = 0;
    let more = false;
    for (let page = 1; page <= PAGES; page += 1) {
      const listed = await get(`${base}/files?per_page=${PAGE}&page=${page}`, token);
      for (const file of listed) {
        if (!under(file.filename, folder)) {
          outside += 1;
          continue;
        }
        if (!under(file.filename, path)) continue;
        if (files.length >= READ_LIMITS.changedFiles) {
          left += 1;
          continue;
        }
        const patch = typeof file.patch === "string" ? file.patch : "";
        const most = Math.min(room, READ_LIMITS.patchCharsPerFile);
        const end = patch.length <= most ? patch.length : Math.max(0, patch.lastIndexOf("\n", most));
        if (end < patch.length || (!patch && file.changes > 0)) cutShort += 1;
        room -= end;
        files.push({ path: file.filename, status: file.status, added: file.additions, removed: file.deletions, ...(end ? { patch: patch.slice(0, end) } : {}) });
      }
      if (listed.length < PAGE) break;
      more = page === PAGES;
    }
    const leftOut = [];
    if (left) leftOut.push(`${left} files: narrow with path`);
    if (more) leftOut.push(`only the first ${PAGE * PAGES} files of the pull request were looked at`);
    if (cutShort) leftOut.push(`changes of ${cutShort} files, in part or whole: narrow with path, or read the files`);
    if (outside) leftOut.push(`${outside} files outside ${folder}/, which is all that is linked`);
    return {
      number,
      title: String(about.title ?? "").slice(0, 300),
      body: String(about.body ?? "").slice(0, 3000),
      author: String(about.user?.login ?? "").slice(0, 60),
      state: about.merged_at ? "merged" : about.draft ? "draft" : String(about.state ?? ""),
      into: String(about.base?.ref ?? "").slice(0, 250),
      files,
      leftOut,
    };
  };
}

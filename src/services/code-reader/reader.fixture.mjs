// A code reader over the test's own git host, with an access service of its own: invented projects and people, and who may read what.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessRuntime } from "../../shared/runtime/runtime.mjs";
import { createCopies } from "./copies.mjs";
import { createGit } from "./git.mjs";
import { startGitServer } from "./git-server.fixture.mjs";
import { createReader } from "./reader.mjs";

export const APOLLO = "a".repeat(24);
export const BOREAS = "b".repeat(24);

export const refused = (code, reason) => Object.assign(new Error(`access: ${code}`), { name: "CodeAccessError", code, reason });

/**
 * `links` maps a project to its links (`{ id, repositoryId, fullName, branch, folder, state, reason }`), `members` a project to the people in
 * it. The identity is the person's name: what the real service reads from the signed header.
 */
export function accessDouble({ token, members, links }) {
  const of = ({ project, identity }) => {
    if (!members[project]?.includes(identity)) throw refused("not_found");
    return links[project] ?? [];
  };
  return {
    repositories: async (who) => of(who).map((link) => ({ private: true, folder: "", state: "ok", ...link })),
    tokenFor: async (who) => {
      const link = of(who).find((each) => each.id === who.repository);
      if (!link) throw refused("not_found");
      if ((link.state ?? "ok") !== "ok") throw refused("paused", link.reason);
      return { token, expiresAt: new Date(Date.now() + 3600_000).toISOString(), fullName: link.fullName, repositoryId: link.repositoryId, branch: link.branch, folder: link.folder ?? "" };
    },
  };
}

export async function startRig({ limits, readMs, programs, reads, now } = {}) {
  // Built at run time so that no line of this file looks like a key.
  const token = `ghs_${"q7".repeat(18)}`;
  const server = await startGitServer({ token });
  const root = mkdtempSync(join(tmpdir(), "code-reader-"));
  const logged = [];
  const links = { [APOLLO]: [], [BOREAS]: [] };
  const members = { [APOLLO]: ["ada"], [BOREAS]: ["bo"] };
  const access = accessDouble({ token, members, links });
  const git = createGit({ runtime: createProcessRuntime(programs ? { programs } : undefined), protocols: "http", readMs });
  const build = (more = {}) => {
    const copies = createCopies({ root, git, limits: { ...limits, ...more }, log: (event) => logged.push(event) });
    return { copies, reader: createReader({ copies, access, git, remote: server.url, reads, now, log: (event) => logged.push(event) }) };
  };
  return {
    token,
    server,
    root,
    logged,
    links,
    members,
    access,
    git,
    ...build(),
    /** A second process over the same volume, as after a restart. */
    restart: build,
    link(project, id, repositoryId, fullName, more = {}) {
      const link = { id, repositoryId, fullName, branch: "main", ...more };
      links[project].push(link);
      return link;
    },
    async close() {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

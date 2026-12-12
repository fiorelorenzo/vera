// Reads and writes the Linear issue a dispatch run is for, through Linear's GraphQL API with the
// owner's own API key (LOR-608). It replaces `orca linear issue|status|comment`, which was the
// only reason a run needed Orca to know about its card: the key is a file the tenant names
// (`dispatch.linearTokenFile`), the writes are made as the person who owns that key, and a
// tenant that names no key simply has runs without an issue tracker.
//
// Status and comment writes never throw: a run that cannot reach Linear still has to run, and
// the cost of losing a write is the card staying in its old column.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ENDPOINT = "https://api.linear.app/graphql";

const expand = (p) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/**
 * @param {{ tokenFile?: string, fetch?: typeof fetch, endpoint?: string }} [options]
 */
export function createLinear({ tokenFile = process.env.DISPATCH_LINEAR_TOKEN_FILE, fetch: fetchImpl = fetch, endpoint = ENDPOINT } = {}) {
  /** The key goes in raw: Linear rejects `Bearer <key>` for a personal key. */
  function token() {
    if (!tokenFile) throw new Error("no Linear API key is configured for this tenant (dispatch.linearTokenFile)");
    return readFileSync(expand(tokenFile), "utf8").trim();
  }

  async function graphql(query, variables = {}) {
    const r = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: token(), "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const j = await r.json();
    if (j.errors) throw new Error(j.errors.map((e) => e.message).join("; "));
    return j.data;
  }

  /** @returns {Promise<import("./worker-runner.mjs").Issue | null>} */
  async function fetchIssue({ identifier, tolerate = false }) {
    try {
      const data = await graphql(
        `query($id:String!){ issue(id:$id){ identifier title url description state{ name } labels{ nodes{ name } } } }`,
        { id: identifier },
      );
      const i = data?.issue;
      if (!i) return null;
      return { identifier: i.identifier, title: i.title, url: i.url, description: i.description ?? "", state: i.state?.name ?? null, labels: (i.labels?.nodes ?? []).map((l) => l.name) };
    } catch (e) {
      if (tolerate) return null;
      throw e;
    }
  }

  async function setIssueStatus({ identifier, status }) {
    try {
      const data = await graphql(
        `query($id:String!){ issue(id:$id){ id team{ states{ nodes{ id name } } } } }`,
        { id: identifier },
      );
      const issue = data?.issue;
      const state = issue?.team?.states?.nodes?.find((s) => s.name.toLowerCase() === String(status).toLowerCase());
      if (!issue || !state) return { ok: false };
      const done = await graphql(`mutation($id:String!,$s:String!){ issueUpdate(id:$id, input:{ stateId:$s }){ success } }`, { id: issue.id, s: state.id });
      return { ok: done?.issueUpdate?.success === true };
    } catch {
      return { ok: false };
    }
  }

  async function addIssueComment({ identifier, body }) {
    try {
      const data = await graphql(`query($id:String!){ issue(id:$id){ id } }`, { id: identifier });
      if (!data?.issue) return { ok: false };
      const done = await graphql(`mutation($id:String!,$b:String!){ commentCreate(input:{ issueId:$id, body:$b }){ success } }`, { id: data.issue.id, b: String(body) });
      return { ok: done?.commentCreate?.success === true };
    } catch {
      return { ok: false };
    }
  }

  return { graphql, fetchIssue, setIssueStatus, addIssueComment };
}

// What the code proof changes in the installer's tenant: first it takes out the services the proof does not use (Vera Code still off), then it turns
// Vera Code on as docs/develop/servers/code.md says to. Pure functions on a `yaml` document.
import { trimTenant } from "../sync-proof/tenant-edit.mjs";

/** Off for the proof. Settings (the person's model grants) and the escalation service (the questions) are what Vera Code asks for. */
export const OFF = ["memory", "selfMonitor", "watch", "pages", "artifacts", "routineNotify"];
export const DROPPED = ["memory", "team-memory", "watch", "pages", "artifacts"];

export const INSTALLATION = "personal-linear";
export const TRACKER_PROJECT = "app";
const BROWSER_PROJECT = "web";
export const APP_ID = 4242;

/** The names in `credentials` and the files they are read from. */
export const CREDENTIALS = {
  LINEAR_CLIENT_ID: "linear.client-id",
  LINEAR_CLIENT_SECRET: "linear.client-secret",
  LINEAR_WEBHOOK_SECRET: "linear-webhook.secret",
  GITHUB_TOKEN_APP: "github-delivery.token",
  GITHUB_APP_KEY: "github-app.pem",
  CODE_API_KEY: "code.token",
};

export function trimForCode(doc) {
  trimTenant(doc, { off: OFF, drop: DROPPED });
  // The check reads a public page, and the proof's installation reaches no public network.
  for (const server of doc.get("servers").items) if (server.get("name") === "websearch") server.delete("healthcheck");
  return doc;
}

export function enableCode(doc, { repo, image, model }) {
  doc.setIn(["features", "code"], true);
  doc.set(
    "code",
    doc.createNode({
      installations: [{ id: INSTALLATION, tracker: "linear", app: { clientId: "LINEAR_CLIENT_ID", clientSecret: "LINEAR_CLIENT_SECRET", webhookSecret: "LINEAR_WEBHOOK_SECRET" } }],
      projects: [
        {
          id: TRACKER_PROJECT,
          installation: INSTALLATION,
          team: "APP",
          states: { rework: "Rework" },
          repos: [{ repo, branch: "main" }],
          credential: "GITHUB_TOKEN_APP",
          checks: ["sh check.sh"],
          delivery: { preview: { trigger: "branch:preview" }, production: { trigger: "tag:release-{sha}", mode: "ask", verify: { check: "https://app.vera.example.test/health" } } },
        },
        // The cards of this team need a browser, which only one of the proof's two machines takes.
        { id: BROWSER_PROJECT, installation: INSTALLATION, team: "WEB", repos: [{ repo, branch: "main" }], credential: "GITHUB_TOKEN_APP", chrome: true, delivery: { merge: "never" } },
      ],
      githubApp: { appId: APP_ID, privateKey: "GITHUB_APP_KEY" },
      agent: { models: { roles: { default: model } }, limits: { wallClockMin: 20, maxCostUsd: 5 } },
      image,
      // The proof is about which machine a card goes to, not about Chromium: the same image stands for the one with it.
      imageChrome: image,
    }),
  );
  for (const [name, file] of Object.entries(CREDENTIALS)) doc.setIn(["credentials", name], file);
  const servers = doc.get("servers");
  if (!servers.items.some((server) => server.get("name") === "code")) {
    servers.add(doc.createNode({ name: "code", transport: { kind: "streamable-http", url: "http://127.0.0.1:8329/mcp" }, auth: { kind: "header", header: "Authorization", ref: "CODE_API_KEY", scheme: "Bearer" }, chatMenu: false, timeout: 60000, healthcheck: { tool: "code_status", args: {} }, writeTools: [], identity: doc.get("id") }));
    doc.get("voices").items[0].get("servers").add("code");
  }
  return doc;
}

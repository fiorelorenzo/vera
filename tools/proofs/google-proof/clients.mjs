// LOR-800: the Google OAuth clients the Google wizard proof makes for itself, at run time. Nothing here is a literal: a client id and a secret have the shape Google's have (an id ending
// `.apps.googleusercontent.com`, a secret with the `GOCSPX` prefix) and are drawn when the proof starts, held in the file the stand-in for Google reads (`clients.json`, in the Docker-in-Docker
// host) and sent to the installation only as a person sends them: the JSON file Google gives, through the Settings route.
import { randomBytes } from "node:crypto";

/** One client per Google account of the proof: `main` is added the old way (the tenant file), `work` by the wizard. */
export const CLIENT_LABELS = ["main", "work"];

export function makeClients(labels = CLIENT_LABELS) {
  return labels.map((label) => ({
    label,
    id: `${String(Math.floor(Math.random() * 9e11) + 1e11)}-${randomBytes(16).toString("hex").slice(0, 32)}.apps.googleusercontent.com`,
    secret: ["GOCSPX", randomBytes(21).toString("base64url")].join("-"),
  }));
}

/** The JSON file Google gives for a Desktop app client (`installed`), as a person has it on their disk. */
export function clientFileText(client) {
  return JSON.stringify({ installed: { client_id: client.id, project_id: "stub-project", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token", auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs", client_secret: client.secret, redirect_uris: ["http://localhost"] } });
}

/** The same with a `web` section: a Web application client, which the wizard refuses (its redirect address would have to be registered one by one). */
export function webClientFileText(client) {
  return JSON.stringify({ web: { client_id: client.id, client_secret: client.secret, redirect_uris: ["https://example.test/oauth2callback"] } });
}

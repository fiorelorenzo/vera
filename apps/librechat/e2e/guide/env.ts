/** The invented person the guide's pictures are taken as. Imported before the mock config, which reads it at load. */
process.env.E2E_USER_NAME ??= 'Alex';
process.env.E2E_USER_EMAIL ??= 'alex@example.com';

/** Ports of their own, so the pictures can be taken while a test run of another checkout holds the usual ones. */
for (const [name, port] of Object.entries({
  MCP_HTTP: 8965,
  MCP_DYNAMIC: 8966,
  MCP_OAUTH: 8967,
  MCP_APP: 8968,
  LABEL: 8969,
  CODE_API: 8970,
  RAG_API: 8971,
  GIT_HOST: 8973,
  ASSISTANTS: 8974,
  FLUX: 8975,
})) {
  process.env[`E2E_${name}_PORT`] ??= String(port);
}
process.env.E2E_BASE_URL ??= 'http://127.0.0.1:3980';

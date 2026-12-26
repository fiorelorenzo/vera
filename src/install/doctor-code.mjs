// What `veractl doctor` and the installation's own check ask Vera Code's service (docs/develop/servers/code.md, "When something stops"): one row for the
// service, one for each tracker's app and one for each runner, each failure saying what to do about it. No row with `features.code` off.

const TIMEOUT_MS = 5000;

/** @returns {Promise<{ name: string, status: "pass" | "fail", reason?: string }[]>} */
export async function checkCode(tenant, { fetchFn = fetch } = {}) {
  if (!tenant.features.code) return [];
  const address = `127.0.0.1:${tenant.code.port}`;
  let status;
  try {
    const res = await fetchFn(`http://${address}/status`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    status = await res.json();
  } catch (error) {
    return [{ name: "code", status: "fail", reason: `Vera Code does not answer on ${address} (${error.message}): see \`docker logs vera-code\`` }];
  }
  const trackers = status.trackers.map(({ id, ok, problem, error }) => {
    const name = `code tracker ${id}`;
    if (ok) return { name, status: "pass" };
    const jira = tenant.code.installations?.some((each) => each.id === id && each.tracker === "jira");
    if (problem === "auth" && jira) return { name, status: "fail", reason: `Jira does not take the service account's token (${error}): make a new API token for it and store it under the name in app.token` };
    if (problem === "auth") return { name, status: "fail", reason: `the tracker does not take the app's token (${error}): connect it again in Settings, Code, or run \`docker exec -it vera-code node src/services/code/linear-app.mjs connect ${id}\`` };
    return { name, status: "fail", reason: `the tracker cannot be reached (${error}): check the machine's way out to it` };
  });
  const runners = status.runners.map(({ id, seenAt, online }) =>
    online ? { name: `code runner ${id}`, status: "pass" } : { name: `code runner ${id}`, status: "fail", reason: `not heard from since ${seenAt}: check that the machine is on and its runner service is running` },
  );
  const service = status.error ? { name: "code", status: "fail", reason: `Vera Code cannot do its work (${status.error}): see \`docker logs vera-code\` and the space left on the disk` } : { name: "code", status: "pass" };
  return [service, ...trackers, ...runners];
}

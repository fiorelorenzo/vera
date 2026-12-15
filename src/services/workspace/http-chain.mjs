// `serveMcp` takes ONE `http` handler for the `/v1/` routes. The workspace service has several (a browser mount's `POST /v1/save`, the head's `GET /v1/file`), and an object literal that
// names `http:` twice keeps the last without a word, so a route would vanish on a merge. The handlers go through here instead: each answers its own path and returns false for any other,
// the first to answer wins, and a path nobody answers is the caller's 404.
/** @param {Array<(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean> | boolean>} handlers */
export const chainHttp = (...handlers) => async (req, res) => {
  for (const handler of handlers) if (await handler(req, res)) return true;
  return false;
};

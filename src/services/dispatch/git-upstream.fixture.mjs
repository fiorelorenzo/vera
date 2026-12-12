// A stand-in for GitHub's git over HTTP, for the tests of the run's git bridge (LOR-1162): a real bare repository served by git's own `upload-pack` and `receive-pack` (`--stateless-rpc`), behind
// HTTP Basic with a token that is judged the way GitHub judges an installation token of the app: `rights(token)` is `write` (a token made with `contents: write`), `read` (`contents: read`) or null
// (not a token). A push needs `write`; a fetch, either. Every request is one entry of `requests` (what was asked, with which rights, and for a push the commands it carried), so a test can say what
// reached "GitHub" and what did not. Not a test.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";

/** The commands at the start of a receive-pack request body (a test's own reading of git's pkt-lines). */
function commandsOf(buf) {
  const out = [];
  let at = 0;
  while (at + 4 <= buf.length) {
    const length = Number.parseInt(buf.toString("latin1", at, at + 4), 16);
    if (!Number.isFinite(length) || length === 0) break;
    const line = buf.toString("utf8", at + 4, at + length).split("\0")[0].replace(/\n$/, "");
    const [oldId, newId, ref] = line.split(" ");
    out.push({ old: oldId, new: newId, ref });
    at += length;
  }
  return out;
}

/**
 * @param {{ dir: string, repo: string, rights: (token: string) => "write" | "read" | null }} options `dir` is the bare repository (made here when it does not exist), served as `/<repo>.git/...`
 */
export async function startGitUpstream({ dir, repo, rights }) {
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--git-dir"], { stdio: "ignore" });
  } catch {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir]);
  }
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://upstream.invalid");
    const basic = /^Basic\s+(.+)$/i.exec(String(req.headers.authorization ?? ""));
    const token = basic ? Buffer.from(basic[1], "base64").toString("utf8").split(":").slice(1).join(":") : "";
    const granted = rights(token);
    const entry = { method: req.method, path: url.pathname, service: url.searchParams.get("service"), token, rights: granted, status: 0, commands: [] };
    requests.push(entry);
    const end = (status, body = "", headers = {}) => {
      entry.status = status;
      res.writeHead(status, { "content-type": "text/plain", ...headers });
      res.end(body);
    };
    const match = /^\/(.+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    if (!match || match[1] !== repo) return end(404, "not found");
    if (!granted) return end(401, "bad credentials", { "www-authenticate": 'Basic realm="github"' });
    const service = match[2] === "info/refs" ? url.searchParams.get("service") : match[2];
    if (service === "git-receive-pack" && granted !== "write") return end(403, "Resource not accessible by integration");
    const git = service === "git-receive-pack" ? "receive-pack" : "upload-pack";
    const env = { ...process.env, GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") };
    if (match[2] === "info/refs") {
      const child = spawn("git", [git, "--stateless-rpc", "--advertise-refs", dir], { env });
      entry.status = 200;
      res.writeHead(200, { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" });
      const preamble = Buffer.from(`# service=${service}\n`);
      if (!env.GIT_PROTOCOL.includes("version=2")) res.write(Buffer.concat([Buffer.from((preamble.length + 4).toString(16).padStart(4, "0")), preamble, Buffer.from("0000")]));
      child.stdout.pipe(res);
      return;
    }
    const child = spawn("git", [git, "--stateless-rpc", dir], { env });
    const chunks = [];
    req.on("data", (chunk) => { chunks.push(chunk); child.stdin.write(chunk); });
    req.on("end", () => {
      if (service === "git-receive-pack") entry.commands = commandsOf(Buffer.concat(chunks));
      child.stdin.end();
    });
    child.stdin.on("error", () => {});
    entry.status = 200;
    res.writeHead(200, { "content-type": `application/x-${service}-result`, "cache-control": "no-cache" });
    child.stdout.pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    dir,
    /** The branches the repository has, as `{ name: commit }`. */
    branches: () => Object.fromEntries(execFileSync("git", ["-C", dir, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map((line) => line.split(" "))),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

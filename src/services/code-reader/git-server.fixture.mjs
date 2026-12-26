// A git host of the test's own: `git http-backend` over loopback, asking for the basic credential a token is sent as, so a fetch of the code
// reader runs exactly as it does against GitHub, with no network. `hold(true)` makes it stop in the middle of the next pack it sends, which is
// how a test catches a fetch while it is running.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const IDENT = { GIT_AUTHOR_NAME: "Ada Example", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada Example", GIT_COMMITTER_EMAIL: "ada@example.com" };
const ENV = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...IDENT };
// More than the largest packet a pack is sent in (64 KiB): a whole one has to arrive before git writes any of it.
const HOLD_AFTER = 100 * 1024;

/** `token` is the one credential the host takes, or a function of the password and the repository's `owner/name` that says whether it does. */
export async function startGitServer({ token }) {
  const takes = typeof token === "function" ? token : (password) => password === token;
  const root = mkdtempSync(join(tmpdir(), "git-server-"));
  const requests = [];
  let holding = false;
  let held = [];
  const git = (dir, args, input) => execFileSync("git", args, { cwd: dir, env: ENV, input, maxBuffer: 256 * 1024 * 1024 }).toString().trim();

  const server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    const [scheme, basic = ""] = (req.headers.authorization ?? "").split(" ");
    const [user, password] = Buffer.from(basic, "base64").toString().split(":");
    const fullName = new URL(req.url, "http://localhost").pathname.slice(1).split(".git/")[0];
    if (scheme !== "Basic" || user !== "x-access-token" || !takes(password, fullName)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-length"] ? { CONTENT_LENGTH: req.headers["content-length"] } : {}),
        ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
        ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: req.headers["git-protocol"] } : {}),
        REMOTE_USER: "x-access-token",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(child.stdin);
    child.stdin.on("error", () => {});
    let head = Buffer.alloc(0);
    let started = false;
    let sent = 0;
    child.stdout.on("data", (chunk) => {
      let body = chunk;
      if (!started) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) return;
        let status = 200;
        const headers = {};
        for (const line of head.subarray(0, end).toString().split("\r\n")) {
          const [name, ...rest] = line.split(":");
          if (name.toLowerCase() === "status") status = Number(rest.join(":").trim().split(" ")[0]);
          else headers[name] = rest.join(":").trim();
        }
        res.writeHead(status, headers);
        started = true;
        body = head.subarray(end + 4);
      }
      // A pack: the answer of the last request of a fetch, the only one larger than a few hundred bytes of negotiation. Enough of it goes
      // through for the other side to have started writing it.
      if (holding && req.method === "POST" && sent + body.length > HOLD_AFTER) {
        res.write(body.subarray(0, Math.max(0, HOLD_AFTER - sent)));
        child.stdout.pause();
        child.stdout.removeAllListeners("data");
        // The answer must not end either: the connection stays open with a pack half sent.
        child.stdout.removeAllListeners("end");
        held.push(() => {
          res.destroy();
          child.kill("SIGKILL");
        });
        return;
      }
      sent += body.length;
      res.write(body);
    });
    child.stdout.on("end", () => res.end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** A repository `owner/name` with a work tree beside it; `commit({ path: content })` writes, commits and publishes. */
    repo(fullName, { branch = "main" } = {}) {
      const bare = join(root, `${fullName}.git`);
      const work = mkdtempSync(join(tmpdir(), "git-work-"));
      execFileSync("git", ["init", "--quiet", "--bare", "-b", branch, bare], { env: ENV });
      for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"], ["http.receivepack", "true"]]) git(bare, ["config", key, value]);
      execFileSync("git", ["init", "--quiet", "-b", branch, work], { env: ENV });
      const publish = (ref = branch) => {
        git(work, ["push", "--quiet", "--force", bare, `HEAD:refs/heads/${ref}`]);
        return git(work, ["rev-parse", "HEAD"]);
      };
      return {
        bare,
        work,
        git: (...args) => git(work, args),
        input: (args, input) => git(work, args, input),
        publish,
        async commit(files, message = "change") {
          const { writeFile, mkdir, rm, symlink } = await import("node:fs/promises");
          for (const [path, content] of Object.entries(files)) {
            const full = join(work, path);
            await mkdir(join(full, ".."), { recursive: true });
            await rm(full, { force: true, recursive: true });
            if (content === null) continue;
            if (typeof content === "object" && !Buffer.isBuffer(content)) await symlink(content.link, full);
            else await writeFile(full, content);
          }
          git(work, ["add", "-A"]);
          git(work, ["commit", "--quiet", "--allow-empty", "-m", message]);
          return publish();
        },
      };
    },
    /** While true, a pack is cut off after its first bytes and the connection stays open; `release()` drops the held ones. */
    hold(value) {
      holding = value;
    },
    get held() {
      return held.length;
    },
    release() {
      for (const drop of held) drop();
      held = [];
    },
    async close() {
      this.release();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

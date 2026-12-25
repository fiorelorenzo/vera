// Every git the code reader runs, on a copy that holds somebody else's files. Nothing of the repository is run or followed: there is no work
// tree (so no checkout filter, no link to follow, no submodule), hooks and the file system monitor are off, the configuration is the one this
// service wrote and nothing of the machine's is read. A read never reaches the network (`GIT_NO_LAZY_FETCH`); only a fetch does, with the
// token on a pipe, so it is in no argument, no variable and no file.

/** Config every call gets, over whatever the copy says. */
const SAFE = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.symlinks=false",
  "core.attributesFile=/dev/null",
  "core.quotePath=false",
  // Larger objects are streamed rather than held: a repository must not decide how much memory the service takes.
  "core.bigFileThreshold=8m",
  "core.deltaBaseCacheLimit=64m",
  "pack.threads=2",
  "grep.threads=2",
  "gc.auto=0",
  "maintenance.auto=false",
  "fetch.recurseSubmodules=false",
  // Every fetch keeps its pack, so a copy is a few large files and not a hundred thousand small ones.
  "fetch.unpackLimit=1",
  "protocol.version=2",
].flatMap((setting) => ["-c", setting]);

const BASE = Object.freeze({
  HOME: "/nonexistent",
  XDG_CONFIG_HOME: "/nonexistent",
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
});

/** What a fetch needs of the machine to reach the host: a proxy and the certificate authorities, when the installation has its own. */
const NETWORK_ENV = ["https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"];

/** Answers git's question for the password of one address with the next line of file descriptor 3, and no other question. */
const HELPER = `!f() { test "$1" = get && IFS= read -r token <&3 && printf 'username=x-access-token\\npassword=%s\\n' "$token"; }; f`;
/** A fetch asks more than once (each helper process it starts asks again); more times than this and something is wrong. */
const TOKEN_LINES = 16;

export function createGit({ runtime, protocols = "https", readMs = 20_000 }) {
  const env = (extra) => ({ PATH: process.env.PATH, ...BASE, ...extra });
  return {
    /** A read of the copy: offline. */
    read(gitDir, args, options = {}) {
      return runtime.run({ program: "git", args: [...SAFE, `--git-dir=${gitDir}`, ...args], cwd: gitDir, env: env({ GIT_NO_LAZY_FETCH: "1" }), timeoutMs: readMs, ...options });
    },
    /**
     * A command that reaches `origin` (`https://host`), authenticated as `token` and nothing else: the token is offered to that origin alone,
     * so a redirect to another host gets none.
     */
    remote(gitDir, args, { token, origin, ...options }) {
      const auth = ["-c", "credential.helper=", "-c", `credential.${origin}.helper=${HELPER}`];
      const network = Object.fromEntries(NETWORK_ENV.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
      return runtime.run({
        program: "git",
        args: [...SAFE, ...auth, `--git-dir=${gitDir}`, ...args],
        cwd: gitDir,
        env: env({ ...network, GIT_ALLOW_PROTOCOL: protocols }),
        secrets: Array(TOKEN_LINES).fill(token),
        ...options,
      });
    },
  };
}

// LOR-1161: which stdio commands run a package that is not pinned, read the way each runner reads its arguments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { npxPackageSets, unpinnedStdioPackage } from "./stdio-pin.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const unpinned = (command, args) => unpinnedStdioPackage("s", command, args);

test("every package runner refuses a package with no exact version and accepts one with it", () => {
  const cases = [
    // [command, args, pinned?]
    ["npx", ["-y", "mcp-discord"], false],
    ["npx", ["-y", "mcp-discord@latest"], false],
    ["npx", ["-y", "mcp-discord@^1.5.0"], false],
    ["npx", ["-y", "mcp-discord@1.5"], false],
    ["npx", ["--yes", "mcp-discord@1.5.4"], true],
    ["npx", ["-y", "mcp-discord@1.5.4", "--token", "x"], true],
    ["npx", ["-y", "@modelcontextprotocol/server-everything"], false],
    ["npx", ["-y", "@modelcontextprotocol/server-everything@2025.1.14"], true],
    ["npx", ["-y", "@scope/tool@1.0.0-beta.2+build.5"], true],
    ["/usr/local/bin/npx", ["-y", "mcp-discord"], false],
    ["npm", ["exec", "--yes", "mcp-discord"], false],
    ["npm", ["exec", "--yes", "mcp-discord@1.5.4"], true],
    ["pnpm", ["dlx", "mcp-discord"], false],
    ["pnpm", ["--silent", "dlx", "mcp-discord@1.5.4"], true],
    ["pnpm", ["-C", "/tmp", "dlx", "mcp-discord"], false],
    ["bunx", ["mcp-discord"], false],
    ["bunx", ["--bun", "mcp-discord@1.5.4"], true],
    ["uvx", ["some-mcp"], false],
    ["uvx", ["some-mcp@latest"], false],
    ["uvx", ["some-mcp>=1.0"], false],
    ["uvx", ["some-mcp==0.4.1"], true],
    ["uvx", ["some-mcp@0.4.1"], true],
    ["uvx", ["--python", "3.12", "some-mcp[extra]==0.4.1rc2"], true],
    ["pipx", ["run", "some-mcp"], false],
    ["pipx", ["run", "some-mcp==0.4.1"], true],
    ["pipx", ["run", "some-mcp@0.4.1"], false],
  ];
  for (const [command, args, pinned] of cases) assert.equal(unpinned(command, args) === null, pinned, `${command} ${args.join(" ")}`);
});

test("the package is the one the runner fetches, not the program's own arguments or an option's value", () => {
  // The option's value is no package: `--registry`'s address is not judged, the package after it is.
  assert.match(unpinned("npx", ["--registry", "https://registry.example.com", "-y", "tool"]) ?? "", /"tool"/);
  // After the package every argument is the program's.
  assert.equal(unpinned("npx", ["-y", "tool@1.0.0", "--from", "something", "unpinned"]), null);
  // `--package` names the package; the positional is the command run from it.
  assert.equal(unpinned("npx", ["-y", "--package=tool@1.0.0", "tool-bin"]), null);
  assert.match(unpinned("npx", ["-y", "-p", "tool", "tool-bin"]) ?? "", /"tool"/);
  assert.equal(unpinned("uvx", ["--from", "tool==1.0.0", "tool-bin"]), null);
  assert.match(unpinned("uvx", ["--from", "tool", "tool-bin"]) ?? "", /"tool"/);
  assert.match(unpinned("uvx", ["--with", "helper", "tool==1.0.0"]) ?? "", /"helper"/);
  assert.equal(unpinned("pipx", ["run", "--spec", "tool==1.0.0", "tool-bin"]), null);
  // A command that is not a package runner is not judged, whatever its arguments say.
  assert.equal(unpinned("node", ["/app/mcp/server.mjs", "npx", "x"]), null);
  assert.equal(unpinned("pnpm", ["install", "left-pad"]), null);
  assert.equal(unpinned("npm", ["run", "start"]), null);
});

test("a git or tarball location needs a full commit, and a path is not a download", () => {
  assert.equal(unpinned("npx", ["-y", `git+https://github.com/owner/repo.git#${COMMIT}`]), null);
  assert.equal(unpinned("npx", ["-y", `github:owner/repo#${COMMIT}`]), null);
  assert.equal(unpinned("npx", ["-y", `https://codeload.github.com/owner/repo/tar.gz/${COMMIT}`]), null);
  assert.equal(unpinned("uvx", ["--from", `git+https://github.com/owner/repo@${COMMIT}`, "tool"]), null);
  assert.equal(unpinned("npx", ["-y", "/app/mcp/tool"]), null);
  assert.match(unpinned("npx", ["-y", "github:owner/repo#main"]) ?? "", /full commit/);
  assert.match(unpinned("npx", ["-y", "github:owner/repo"]) ?? "", /full commit/);
  assert.match(unpinned("npx", ["-y", "git+https://github.com/owner/repo.git#v1.2.3"]) ?? "", /full commit/);
  assert.match(unpinned("npx", ["-y", "git+https://github.com/owner/repo.git#0123456"]) ?? "", /full commit/, "a short id is not enough: it can become ambiguous");
  assert.match(unpinned("npx", ["-y", "https://example.com/tool-latest.tgz"]) ?? "", /full commit/);
});

test("the message names the server, the runner and the package, and says what to write", () => {
  const message = unpinnedStdioPackage("discord-notes", "npx", ["-y", "mcp-discord"]);
  assert.match(message, /^server "discord-notes": stdio runs `npx` on "mcp-discord"/);
  assert.match(message, /`mcp-discord@<version>`/);
  assert.match(message, /npm view mcp-discord version/);
  assert.match(unpinnedStdioPackage("s", "pnpm", ["dlx", "@scope/tool"]), /runs `pnpm dlx` on "@scope\/tool".*`@scope\/tool@<version>`/);
  assert.match(unpinnedStdioPackage("s", "pipx", ["run", "tool"]), /runs `pipx run` on "tool".*`tool==<version>`/);
});

test("the packages the image fetches are the npx servers' own, once each, and nothing else", () => {
  const stdio = (command, args) => ({ transport: { kind: "stdio", command, args } });
  const tenant = {
    servers: [
      { transport: { kind: "streamable-http", url: "https://example.com/mcp" } },
      stdio("npx", ["-y", "mcp-discord@1.5.4"]),
      stdio("npx", ["--yes", "mcp-discord@1.5.4", "--other"]),
      stdio("npx", ["-y", "-p", "a@1.0.0", "-p", "b@2.0.0", "a-bin"]),
      stdio("npx", ["-y", "/app/mcp/tool"]),
      stdio("npm", ["exec", "--yes", "tool@3.0.0"]),
      stdio("uvx", ["some-mcp==0.4.1"]),
      stdio("pnpm", ["dlx", "other@1.0.0"]),
      stdio("node", ["/app/mcp/x.mjs"]),
    ],
  };
  assert.deepEqual(npxPackageSets(tenant), [["mcp-discord@1.5.4"], ["a@1.0.0", "b@2.0.0"], ["tool@3.0.0"]]);
  assert.deepEqual(npxPackageSets({}), []);
});

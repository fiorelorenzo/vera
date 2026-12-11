#!/usr/bin/env node
// The `assistant` binary (LOR-373): render, sync, doctor, up (and install, backup, restore, version, update and rollback, which parse their own arguments). This file only parses argv and
// dispatches; every actual decision (what a tenant looks like, how to render one, what "healthy"
// means) lives in packages/core's own modules or in this package's lib/, never duplicated here.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadInstallEnv } from "@assistant/core/install.mjs";
import { parseArgs } from "../lib/args.mjs";
import { CliError } from "../lib/errors.mjs";
import { runRender } from "../lib/render.mjs";
import { runSync } from "../lib/sync.mjs";
import { runDoctor } from "../lib/doctor.mjs";
import { runUp } from "../lib/up.mjs";
import { runApply } from "../lib/apply.mjs";
import { runConfig } from "../lib/config.mjs";
import { runConnector } from "../lib/connector.mjs";
import { runBrowser } from "../lib/browser.mjs";
import { runSelfMonitor } from "../lib/self-monitor.mjs";
import { runSkillsForgetDatabaseCopies } from "../lib/skills.mjs";
import { runLibraryImport } from "../lib/library-import.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// `packages/cli/bin` -> the repo root, three levels up. Overridable so a test (or a checkout
// laid out unusually) can point this somewhere else without every command re-deriving it.
const REPO_ROOT = process.env.ASSISTANT_REPO_ROOT ?? join(HERE, "..", "..", "..");

async function main(argv) {
  // The box's own settings (tenants root, credentials dir, data dirs): `<config home>/install.env`.
  loadInstallEnv();
  // LOR-641: `install` is the one command that runs before a tenant exists, with a parser of its own (its flags are
  // answers, and its secrets are never arguments): it hands the CLI's own render and up to the installer.
  if (argv[0] === "install") {
    const { runInstallCommand } = await import("@assistant/install/cli.mjs");
    return runInstallCommand(argv.slice(1), { runUp, runRender: (a) => runRender(a) });
  }
  // LOR-778: `backup` and `restore` have a parser of their own as well (a secret is never an argument, and `--from-devbox` names no tenant of the CLI's tenants root).
  if (argv[0] === "backup" || argv[0] === "restore") {
    const { runBackupCommand, runRestoreCommand } = await import("@assistant/install/backup-cli.mjs");
    return argv[0] === "backup" ? runBackupCommand(argv.slice(1), { repoRoot: REPO_ROOT }) : runRestoreCommand(argv.slice(1), { runUp, runRender: (a) => runRender(a) });
  }
  // LOR-1148: `vault status` and `vault rekey` (the installation's vault key and what it has sealed) parse their own arguments too.
  if (argv[0] === "vault") {
    const { runVaultCommand } = await import("../lib/vault.mjs");
    return runVaultCommand(argv.slice(1));
  }
  // LOR-779: `version`, `update` and `rollback` (a release is a set of images by digest; docs/install.md, "Updating") parse their own arguments too.
  if (argv[0] === "version" || argv[0] === "update" || argv[0] === "rollback") {
    const { runUpdateCommand } = await import("@assistant/install/update-cli.mjs");
    return runUpdateCommand(argv[0], argv.slice(1));
  }
  const args = parseArgs(argv);

  switch (args.command) {
    case "render": {
      await runRender({ repoRoot: REPO_ROOT, tenant: args.tenant, target: args.target, out: args.out, preflight: args.preflight });
      return 0;
    }
    case "sync": {
      const { exitCode } = runSync({ repoRoot: REPO_ROOT, tenant: args.tenant, write: args.write, record: args.record, out: args.out });
      return exitCode;
    }
    case "doctor": {
      const { exitCode } = await runDoctor({ repoRoot: REPO_ROOT, tenant: args.tenant, compose: args.compose, json: args.json, offline: args.offline });
      return exitCode;
    }
    case "up": {
      const { exitCode } = await runUp({ repoRoot: REPO_ROOT, tenant: args.tenant, compose: args.compose, dryRun: args.dryRun });
      return exitCode;
    }
    case "apply": {
      const { exitCode } = await runApply({ repoRoot: REPO_ROOT, tenant: args.tenant, class: args.class, roles: args.roles, compose: args.compose, dryRun: args.dryRun, skipDoctor: args.skipDoctor, skipSync: args.skipSync });
      return exitCode;
    }
    case "config": {
      const { exitCode } = await runConfig({ tenant: args.tenant, subcommand: args.subcommand, file: args.file, commit: args.commit, as: args.as, limit: args.limit, json: args.json, dryRun: args.dryRun });
      return exitCode;
    }
    case "connector": {
      const { exitCode } = await runConnector({ tenant: args.tenant, subcommand: args.subcommand, dryRun: args.dryRun, as: args.as });
      return exitCode;
    }
    case "self-monitor": {
      // LOR-783: one pass of the installation's own check (the compose service and the devbox timer run it every minute).
      const { exitCode } = await runSelfMonitor({ repoRoot: REPO_ROOT, tenant: args.tenant, compose: args.compose, json: args.json });
      return exitCode;
    }
    case "browser": {
      const { exitCode } = await runBrowser({ repoRoot: REPO_ROOT, tenant: args.tenant, subcommand: args.subcommand, voice: args.voice });
      return exitCode;
    }
    case "skills": {
      // LOR-920: `assistant skills forget-database-copies`; parseArgs already checked the subcommand is the one it knows.
      const { exitCode } = await runSkillsForgetDatabaseCopies({ tenant: args.tenant, dryRun: args.dryRun, discardFiles: args.discardFiles });
      return exitCode;
    }
    case "library": {
      // LOR-925: `assistant library import`; parseArgs already checked the subcommand and that --person and --from are present.
      const { exitCode } = await runLibraryImport({ tenant: args.tenant, person: args.person, from: args.from, machine: args.machine, machineSkills: args.machineSkills, notes: args.notes, dryRun: args.dryRun });
      return exitCode;
    }
    default:
      // parseArgs already rejects anything not in this set; unreachable in practice.
      throw new CliError(`unknown command "${args.command}"`);
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    // Every module this dispatches to (loadTenant, the renderers, docker spawns)
    // already raises a one-line, human-actionable message; printing a stack on top of that
    // would bury it. `exitCode` is only ever set on a `CliError` (2 for the three
    // absent-tenant states from docs/tenants.md, 1 for everything else this catches).
    console.error(err.message ?? String(err));
    process.exitCode = err.exitCode ?? 1;
  });

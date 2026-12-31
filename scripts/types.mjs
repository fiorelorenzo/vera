// Writes the types of the protocol for the interface. With --check it fails when the ones in the repository are old.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = "packages/client/src/generated";
const check = process.argv.includes("--check");
const made = check ? mkdtempSync(join(tmpdir(), "vera-types-")) : folder;
if (!check) rmSync(folder, { recursive: true, force: true });
execFileSync(
	"cargo",
	[
		"test",
		"-q",
		"--locked",
		"-p",
		"vera-protocol",
		"-p",
		"vera-domain",
		"-p",
		"vera-device",
		"--lib",
		"export_bindings",
	],
	{
		stdio: ["ignore", "ignore", "inherit"],
		env: { ...process.env, TS_RS_EXPORT_DIR: check ? made : join(process.cwd(), folder) },
	},
);
if (check) {
	try {
		execFileSync("git", ["diff", "--no-index", "--stat", folder, made], { stdio: "inherit" });
	} catch {
		console.error("The types of the protocol are old: run `pnpm types` and commit what changes.");
		process.exitCode = 1;
	}
	rmSync(made, { recursive: true, force: true });
}

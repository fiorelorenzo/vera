/* The checks a job ran: the commands that test, check or build, with the outcome the computer saw. */
import type { Work } from "@vera/client";

const CHECKS = [
	/^(npm|pnpm|yarn|bun)( run)?( -\S+)* (test|lint|check|typecheck|type-check|build|tsc)\b/,
	/^(npx |pnpm (exec )?|bunx )?(vitest|jest|playwright test|tsc|eslint|biome (check|lint|ci))\b/,
	/^cargo (test|clippy|check|build|nextest)\b/,
	/^(python3? -m )?(pytest|mypy|ruff( check)?|unittest)\b/,
	/^go (test|vet|build)\b/,
	/^(make|just) (test|check|lint|build)\b/,
	/^(mvn|gradle|\.\/gradlew)( -\S+)* (test|check|verify|build)\b/,
	/^(sh |bash |\.\/)?(\S*\/)?(check|test|lint)(\.sh)?$/,
	/^(dotnet|swift|mix|rails) test\b/,
];

/** Whether a command checks the work: any of its parts, after what only sets it up. */
export const isCheck = (command: string) =>
	command
		.split(/&&|\|\||;|\n|\|/)
		.map((part) => part.trim().replace(/^(\w+=\S+\s+)+|^(timeout \S+\s+)/, ""))
		.some((part) => CHECKS.some((one) => one.test(part)));

export type Check = {
	command: string;
	ok: boolean;
	output: string;
	/** Files were written after it ran: it did not see them. */
	stale: boolean;
};

/** The last run of each check, in the order they first ran. */
export function checksOf(work: readonly Work[]): Check[] {
	const checks = new Map<string, Check>();
	for (const one of work) {
		if (one.did !== "step") continue;
		if (["write", "edit", "ast_edit"].includes(one.tool) && one.result?.ok) {
			for (const check of checks.values()) check.stale = true;
		}
		if (one.tool !== "bash" || !one.result) continue;
		let input: unknown;
		try {
			input = JSON.parse(one.input);
		} catch {
			continue;
		}
		if (!input || typeof input !== "object" || !("command" in input)) continue;
		const { command } = input;
		if (typeof command !== "string" || !isCheck(command)) continue;
		checks.set(command, { command, ok: one.result.ok, output: one.result.output, stale: false });
	}
	return [...checks.values()];
}

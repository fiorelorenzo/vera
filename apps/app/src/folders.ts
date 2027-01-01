/** Where a job may work, apart from the screens: the folders computers share, and which one is proposed. */
import type { AgentId, Computer, JobFolder, Listed, LocalComputer } from "@vera/client";

export type Choice = JobFolder & {
	/** The computer's name. */
	on: string;
	/** The job works on a copy that comes back as commits. Otherwise it writes in the folder. */
	copy: boolean;
};

/** How many of the folders used lately come first. */
const LATELY = 3;

export const same = (a: JobFolder | undefined, b: JobFolder) => a?.computer === b.computer && a.path === b.path;

/** The last part of a path, which is what a folder goes by. */
export const named = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/**
 * The folders a job of `agent` may be given, and the one proposed: where this agent worked last, else this computer's
 * usual one, else the usual one of a computer that is on. Those used lately come first. Of the computer the app runs on
 * what it says itself is taken, which is newer than what the server was told.
 */
export function folderChoices(
	computers: readonly Computer[],
	local: LocalComputer | null,
	jobs: readonly Listed[],
	agent: AgentId | undefined,
): { choices: Choice[]; proposed: Choice | undefined } {
	// This computer first, then those on, as the order of the proposal.
	const ordered = [...computers].sort(
		(a, b) => Number(b.id === local?.id) - Number(a.id === local?.id) || Number(b.on) - Number(a.on),
	);
	const all = ordered.flatMap((computer) => {
		const folders = computer.id === local?.id ? local.folders : (computer.machine?.folders ?? []);
		return folders
			.filter((folder) => folder.work && !folder.missing)
			.map((folder) => ({
				computer: computer.id,
				path: folder.path,
				on: computer.name,
				// With no protection there is no copy: a project is written in like any folder.
				copy: folder.repository && !computer.missing,
			}));
	});
	const used = jobs.filter((job) => job.yours && job.folder).sort((a, b) => b.at - a.at);
	const find = (folder: JobFolder | null | undefined) =>
		folder ? all.find((choice) => same(folder, choice)) : undefined;
	const lately = [...new Set(used.map((job) => find(job.folder)).filter((choice) => choice !== undefined))];
	const recent = lately.slice(0, LATELY);
	// The last one of theirs that is still shared.
	const own = used.filter((job) => job.agent === agent).map((job) => find(job.folder));
	const proposed = own.find((choice) => choice !== undefined) ?? all[0];
	return { choices: [...recent, ...all.filter((choice) => !recent.includes(choice))], proposed };
}

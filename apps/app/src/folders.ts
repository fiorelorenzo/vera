/** Where work may go, apart from the screens: the folders computers share, in the order they are offered. */
import type { AgentId, Computer, ComputerId, JobFolder, Listed, LocalComputer } from "@vera/client";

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
 * The folders a conversation of `agent` may be given: where this agent worked last, then the others used lately, then
 * what computers share, this computer first and then those on. None is taken without the person's choice. Of the
 * computer the app runs on what it says itself is taken, which is newer than what the server was told. With `on`, only
 * the folders of that computer. The usual folder of a computer is where work goes with no choice: it is offered only
 * to tell computers apart.
 */
export function folderChoices(
	computers: readonly Computer[],
	local: LocalComputer | null,
	jobs: readonly Listed[],
	agent: AgentId | undefined,
	on?: ComputerId,
): Choice[] {
	const ordered = [...computers]
		.filter((computer) => on === undefined || computer.id === on)
		.sort((a, b) => Number(b.id === local?.id) - Number(a.id === local?.id) || Number(b.on) - Number(a.on));
	const working = ordered.map((computer) => {
		const folders = computer.id === local?.id ? local.folders : (computer.machine?.folders ?? []);
		return { computer, folders: folders.filter((folder) => folder.work && !folder.missing) };
	});
	const several = working.filter(({ folders }) => folders.length > 0).length > 1;
	const all = working.flatMap(({ computer, folders }) =>
		folders
			.filter((folder) => several || !folder.usual)
			.map((folder) => ({
				computer: computer.id,
				path: folder.path,
				on: computer.name,
				// With no protection there is no copy: a project is written in like any folder.
				copy: folder.repository && !computer.missing,
			})),
	);
	const used = jobs.filter((job) => job.yours && job.folder).sort((a, b) => b.at - a.at);
	const find = (folder: JobFolder | null | undefined) =>
		folder ? all.find((choice) => same(folder, choice)) : undefined;
	const shared = (jobs: readonly Listed[]) =>
		jobs.map((job) => find(job.folder)).filter((choice) => choice !== undefined);
	// The agent's own last one first, then the others by when they were used.
	const own = shared(used.filter((job) => job.agent === agent)).slice(0, 1);
	const recent = [...new Set([...own, ...shared(used)])].slice(0, LATELY);
	return [...recent, ...all.filter((choice) => !recent.includes(choice))];
}

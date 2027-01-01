// @vitest-environment node
/* Which folders a job is offered, and which one is proposed. */
import type { Computer, Listed, LocalComputer, SharedFolder } from "@vera/client";
import { describe, expect, test } from "vitest";
import { folderChoices } from "./folders";

const folder = (path: string, more: Partial<SharedFolder> = {}): SharedFolder => ({
	path,
	work: true,
	usual: false,
	repository: false,
	missing: false,
	not_shared: null,
	...more,
});
const computer = (id: string, on: boolean, folders: SharedFolder[], more: Partial<Computer> = {}) =>
	({ id, name: id, on, missing: null, machine: { folders }, ...more }) as unknown as Computer;
const job = (agent: string, at: number, computer: string, path: string) =>
	({ agent, at, yours: true, folder: { computer, path } }) as unknown as Listed;

const mini = computer("mini", true, [folder("/srv/studio", { repository: true })]);
const laptop = computer("laptop", false, [
	folder("/Users/luca/Vera"),
	folder("/Users/luca/app", { repository: true }),
	folder("/Users/luca/listini", { work: false }),
	folder("/Volumes/via", { missing: true }),
]);
const paths = (choices: { path: string }[]) => choices.map((choice) => choice.path);

describe("the folders of a job", () => {
	test("are the ones computers share to work in, this computer first", () => {
		expect(paths(folderChoices([mini, laptop], null, [], "a1"))).toEqual([
			"/srv/studio",
			"/Users/luca/Vera",
			"/Users/luca/app",
		]);
		const local: LocalComputer = { id: "laptop", folders: [folder("/Users/luca/nuova")] };
		expect(paths(folderChoices([mini, laptop], local, [], "a1"))).toEqual(["/Users/luca/nuova", "/srv/studio"]);
		// A conversation that is on a computer takes that one's folders alone.
		expect(paths(folderChoices([mini, laptop], null, [], "a1", "mini"))).toEqual(["/srv/studio"]);
	});

	test("the usual folder of a computer is offered only to tell computers apart", () => {
		const own = computer("own", true, [folder("/Users/luca/Vera", { usual: true }), folder("/Users/luca/app")]);
		expect(paths(folderChoices([own], null, [], "a1"))).toEqual(["/Users/luca/app"]);
		expect(paths(folderChoices([own, mini], null, [], "a1"))).toContain("/Users/luca/Vera");
	});

	test("the one the agent used last comes first, then those used lately", () => {
		const jobs = [
			job("a1", 1, "mini", "/srv/studio"),
			job("a1", 3, "laptop", "/Users/luca/app"),
			job("a2", 5, "laptop", "/Users/luca/Vera"),
			// No longer shared: not offered.
			job("a1", 9, "laptop", "/Users/luca/tolta"),
		];
		expect(paths(folderChoices([mini, laptop], null, jobs, "a1"))).toEqual([
			"/Users/luca/app",
			"/Users/luca/Vera",
			"/srv/studio",
		]);
		expect(paths(folderChoices([mini, laptop], null, jobs, "a2"))[0]).toBe("/Users/luca/Vera");
	});

	test("a project is copied only behind the protection", () => {
		const open = computer("open", true, [folder("/srv/app", { repository: true })], {
			missing: { missing: "off" },
		});
		expect(folderChoices([open, mini], null, [], undefined).map((choice) => choice.copy)).toEqual([false, true]);
	});
});

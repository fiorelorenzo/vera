// Writes what omp knows about its own settings, read from its source at one tag. Run it by hand with bun when
// `vera_omp::VERSION` changes: `bun scripts/omp-settings.mjs`. Another version goes to another file, to compare:
// `bun scripts/omp-settings.mjs 19.8.16 /tmp/before.json`. It needs git, curl, tar and the network, and no login.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { checked } from "./integrity.mjs";

const repository = resolve(import.meta.dirname, "..");

if (process.argv[2] === "--read") {
	await read(process.argv[3], process.argv[4]);
	// omp's modules leave timers behind.
	process.exit(0);
}
generate(
	process.argv[2] ?? pinned(),
	resolve(process.argv[3] ?? join(repository, "crates/settings/data/omp-settings.json")),
);

function pinned() {
	const source = readFileSync(join(repository, "crates/omp/src/lib.rs"), "utf8");
	const found = source.match(/pub const VERSION: &str = "([^"]+)";/);
	if (!found) throw new Error("crates/omp/src/lib.rs has no VERSION");
	return found[1];
}

function generate(version, out) {
	if (!process.versions.bun) throw new Error("run this with bun: omp's source is TypeScript that only bun loads");
	const work = mkdtempSync(join(tmpdir(), "vera-omp-settings-"));
	const source = join(work, "omp");
	const home = join(work, "home");
	try {
		const run = (command, args, options) => execFileSync(command, args, { stdio: "inherit", ...options });
		run("git", [
			"-c",
			"advice.detachedHead=false",
			"clone",
			"--quiet",
			"--depth",
			"1",
			"--branch",
			`v${version}`,
			"https://github.com/can1357/oh-my-pi",
			source,
		]);
		run(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts", "--silent"], { cwd: source });
		// The registry imports omp's native part, which is published ready built for the same version.
		const leaf = `pi-natives-${process.platform}-${process.arch}`;
		const archive = join(work, "natives.tgz");
		const about = run("curl", ["-fsSL", `https://registry.npmjs.org/@oh-my-pi/${leaf}/${version}`], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		const { dist } = JSON.parse(about);
		run("curl", ["-fsSL", "-o", archive, dist.tarball]);
		checked(readFileSync(archive), dist.integrity);
		run("tar", ["xzf", archive, "-C", work]);
		for (const file of readdirSync(join(work, "package")).filter((file) => file.endsWith(".node")))
			writeFileSync(join(source, "packages/natives/native", file), readFileSync(join(work, "package", file)));

		// A home of its own and nothing of this shell: no settings, login or variable of the person reaches omp.
		mkdirSync(home);
		const made = join(work, "settings.json");
		run(process.execPath, [import.meta.filename, "--read", source, made], {
			cwd: source,
			env: { HOME: home, PATH: process.env.PATH, TZ: "UTC", LANG: "en_US.UTF-8" },
		});
		mkdirSync(resolve(out, ".."), { recursive: true });
		writeFileSync(out, readFileSync(made));
		console.log(`omp ${version}: ${JSON.parse(readFileSync(made, "utf8")).settings.length} settings in ${out}`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Loads omp's registry and writes everything it holds about each setting. */
async function read(source, out) {
	const packages = join(source, "packages");
	const src = join(packages, "coding-agent/src");
	const registry = await import(join(src, "config/registry.ts"));
	const { orderedSettings } = await import(join(src, "config/all-settings.ts"));
	const { SETTING_TABS, TAB_GROUPS } = await import(join(src, "config/settings-defs.ts"));
	const { version } = JSON.parse(readFileSync(join(packages, "coding-agent/package.json"), "utf8"));
	const settings = orderedSettings();
	if (settings.length !== registry.all().length)
		throw new Error("omp registers settings that config/all-settings.ts does not list");

	const files = new Map();
	for (const name of readdirSync(packages)) {
		let entries;
		try {
			entries = readdirSync(join(packages, name, "src"), { recursive: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!/\.tsx?$/.test(entry) || entry.includes("node_modules")) continue;
			const path = join(packages, name, "src", entry);
			files.set(relative(packages, path), readFileSync(path, "utf8"));
		}
	}

	// The module that declares each setting, and the name it exports it with.
	const declared = new Map();
	for (const [file, text] of files) {
		if (!file.startsWith("coding-agent/src/") || !/\bregister\(\{/.test(text)) continue;
		const collect = (value, name) => {
			if (value instanceof registry.Setting) {
				// Some families of settings are registered in a loop, with the id put together.
				const family = `\`${value.segments.slice(0, -1).join(".")}.\${`;
				if (!declared.has(value) && (text.includes(`"${value.id}"`) || text.includes(family)))
					declared.set(value, { file, name });
			} else if (value && typeof value === "object" && !Array.isArray(value)) {
				for (const nested of Object.values(value)) collect(nested, name);
			}
		};
		for (const [name, value] of Object.entries(await import(join(packages, file)))) collect(value, name);
	}
	const users = new Map([...declared.values()].map(({ name }) => [name, []]));
	for (const [file, text] of files) {
		if (file.endsWith("config/all-settings.ts")) continue;
		for (const name of new Set(text.match(/\bcfg[A-Za-z0-9_]+/g))) users.get(name)?.push(file);
	}

	const data = {
		omp: version,
		tabs: SETTING_TABS,
		groups: TAB_GROUPS,
		settings: settings.map((setting) => entry(setting, declared.get(setting), users)),
	};
	writeFileSync(out, `${JSON.stringify(data, null, "\t")}\n`);
}

function entry(setting, declared, users) {
	if (!declared) throw new Error(`no module of omp declares ${setting.id}`);
	const definition = setting.definition;
	const ui = definition.ui ?? {};
	const value = definition.default;
	if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${setting.id}: ${value} has no JSON`);
	const options = Array.isArray(ui.options)
		? ui.options.map(({ value, label, description, condition }) => ({ value, label, description, condition }))
		: ui.options;
	const env = typeof definition.env === "string" ? definition.env : definition.env?.name;
	// JSON.stringify leaves out what is undefined.
	return {
		id: setting.id,
		type: setting.type,
		values: definition.values,
		items: definition.items?.values,
		default: value,
		tab: ui.tab,
		group: ui.group,
		label: ui.label,
		description: ui.description ?? definition.description,
		warning: ui.warning,
		condition: ui.condition,
		options,
		editor: ui.editor,
		ordered: ui.ordered,
		credential: setting.isCredential || undefined,
		env,
		env_fallback: setting.envFallback || undefined,
		merge: definition.merge,
		path_scoped: definition.pathScoped,
		protocol_default: definition.protocolDefault,
		prepaint: definition.prepaint,
		validates: definition.validate || definition.validateRaw ? true : undefined,
		normalizes: definition.normalize ? true : undefined,
		declared: declared.file,
		read: users.get(declared.name).filter((file) => file !== declared.file),
	};
}

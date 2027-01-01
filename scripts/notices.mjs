// Writes the third-party notices owed by what is given to people: the crates linked into a program, and for the app
// also the packages of its interface and the drawings it carries. `node scripts/notices.mjs <crate> <out> [package]`,
// where [package] is the folder of a web package built into the program.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOTICE = /^(licen[cs]e|notice|copying|copyright|ofl)/i;

const texts = (folder) =>
	readdirSync(folder)
		.filter((name) => NOTICE.test(name) && statSync(join(folder, name)).isFile())
		.sort()
		.map((name) => readFileSync(join(folder, name), "utf8").replaceAll("\r\n", "\n").trim());

/** The crates linked into `name`, on whatever system it is built for: not what only builds or tests it. */
function crates(name) {
	const told = JSON.parse(
		execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
	);
	const packages = new Map(told.packages.map((p) => [p.id, p]));
	const nodes = new Map(told.resolve.nodes.map((n) => [n.id, n]));
	const start = told.packages.find((p) => p.name === name && p.source === null);
	if (!start) throw new Error(`no crate of this repository is ${name}`);
	const seen = new Set([start.id]);
	for (const id of seen) {
		for (const dep of nodes.get(id).deps) {
			if (dep.dep_kinds.some((kind) => kind.kind === null)) seen.add(dep.pkg);
		}
	}
	return [...seen]
		.map((id) => packages.get(id))
		.filter((p) => p.source !== null || p.manifest_path.includes(`${sep}third_party${sep}`))
		.map((p) => ({
			name: `${p.name} ${p.version}`,
			license: p.license ?? "see its text",
			source: p.repository ?? "",
			by: p.authors.join(", "),
			texts: texts(dirname(p.manifest_path)),
		}));
}

/** The packages a web package is built from, through those of this repository. */
function packages(folder) {
	const found = new Map();
	const walk = (from) => {
		const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
		for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
			let at = from;
			while (!existsSync(join(at, "node_modules", name)) && at !== dirname(at)) at = dirname(at);
			// An optional one of another system is not there, and not in the program.
			if (!existsSync(join(at, "node_modules", name))) continue;
			const dep = realpathSync(join(at, "node_modules", name));
			if (found.has(dep)) continue;
			const its = JSON.parse(readFileSync(join(dep, "package.json"), "utf8"));
			const ours = !dep.includes(`${sep}node_modules${sep}`);
			found.set(
				dep,
				ours
					? undefined
					: {
							name: `${its.name} ${its.version}`,
							license: its.license ?? "see its text",
							by: typeof its.author === "string" ? its.author : (its.author?.name ?? ""),
							texts: texts(dep),
						},
			);
			walk(dep);
		}
	};
	walk(folder);
	return [...found.values()].filter(Boolean);
}

/** Drawings copied into a package, with their licence beside them. */
function drawings(folder) {
	const logos = join(folder, "src", "logos");
	return existsSync(logos) ? [{ name: "Provider logos", license: "MIT", by: "", texts: texts(logos) }] : [];
}

const MIT = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const BSD3 = `BSD 3-Clause License

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote
   products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

const holder = (by, text) => (by ? `Copyright (c) ${by}\n\n${text}` : text);

/** One text for all that carry the same one. A package that ships none gets that of the licence it names. */
export function notices(all) {
	const shipped = all.flatMap((one) => one.texts);
	const apache = shipped.find((t) => /^\s*Apache License\s+Version 2\.0/.test(t));
	const mozilla = shipped.find((t) => /^\s*Mozilla Public License,? [Vv]ersion 2\.0/.test(t));
	const by = new Map();
	for (const one of all) {
		let own = one.texts;
		if (own.length === 0) {
			if (apache && one.license.includes("Apache-2.0")) own = [apache];
			else if (/\bMIT\b/.test(one.license)) own = [holder(one.by, MIT)];
			else if (/\bBSD-3-Clause\b/.test(one.license)) own = [holder(one.by, BSD3)];
			else if (mozilla && one.license.includes("MPL-2.0")) own = [mozilla];
			else throw new Error(`${one.name} (${one.license}) ships no licence text`);
		}
		for (const text of own)
			by.set(text, [...(by.get(text) ?? []), `${one.name} (${one.license})${one.source ? ` ${one.source}` : ""}`]);
	}
	return [...by]
		.map(([text, names]) => `${names.sort().join("\n")}\n\n${text}`)
		.sort()
		.join(`\n\n${"-".repeat(40)}\n\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [crate, out, web] = process.argv.slice(2);
	if (!out) throw new Error("usage: node scripts/notices.mjs <crate> <out> [package]");
	const folder = web && resolve(web);
	const all = [...crates(crate), ...(folder ? [...packages(folder), ...drawings(folder)] : [])];
	mkdirSync(dirname(resolve(out)), { recursive: true });
	writeFileSync(out, `${notices(all)}\n`);
}

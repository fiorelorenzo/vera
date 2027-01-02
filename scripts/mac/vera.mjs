#!/usr/bin/env node
// Everything of Vera on one Mac, for its person alone: the database, the server, the account service, the computer's
// runner and the app, listening on this machine only. No Docker, no administrator password. The system knows one
// background item of it, "Vera": one launchd agent of theirs whose program is the app's own, which starts and watches
// the rest (`apps/app/src-tauri/src/services.rs`). `node scripts/mac/vera.mjs help` says what it does.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gathered, redacted } from "./redact.mjs";

/** The Postgres of the install, from theseus-rs/postgresql-binaries, with what its files hash to. */
const POSTGRES = {
	version: "18.6.0",
	arm64: ["aarch64", "a257bcdb8aa3301a13d6a5bcec48f8c9517045b7cbae71e50788b2615539e95b"],
	x64: ["x86_64", "f8918fbe747e0d79bda58ad8f8afcf23ac384b847ff3af18856f0825ba54b031"],
};
const HOME = os.homedir();
/** The folders inside `folder`, named as versions, the newest first. */
const newest = (folder) =>
	fs.existsSync(folder)
		? fs
				.readdirSync(folder)
				.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
				.map((one) => path.join(folder, one))
		: [];
const UID = process.getuid();
const DOMAIN = `gui/${UID}`;
const AGENTS = path.join(HOME, "Library/LaunchAgents");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const GB = 1024 ** 3;
/** What a first build needs free, and what an update needs besides a second copy of the data. */
const BUILD_NEEDS = 10 * GB;
const LOW_DISK = 2 * GB;
const MARKER = "updating.json";
const NODE_MAJOR = 24;
/** Where the programs of a developer are that a shell with no profile, as one over SSH, may not look in. */
const PLACES = [
	path.join(HOME, ".cargo/bin"),
	...newest(path.join(HOME, ".nvm/versions/node")).map((one) => path.join(one, "bin")),
	"/opt/homebrew/bin",
	"/opt/homebrew/opt/node@24/bin",
	"/usr/local/bin",
	path.join(HOME, "Library/pnpm"),
	path.join(HOME, ".volta/bin"),
	path.join(HOME, ".local/share/mise/shims"),
];

const WORDS = {
	it: {
		notMac: "Questa installazione è per il Mac.",
		need: (what, how) => `Serve ${what}, e non l'ho trovato nel PATH né nei posti soliti. ${how}`,
		nobody: "Nessuno è entrato allo schermo di questo Mac: entra con il tuo utente, poi riprova.",
		unasked: "Qui non c'è nessuno a cui chiedere: usa --yes.",
		disk: (free, need) => `Il disco è quasi pieno: liberi ${free} GB, ne servono ${need}.`,
		port: (port) => `La porta ${port} è già usata da un altro programma: scegline un'altra con --port.`,
		installed: "Vera è già installata: per aggiornarla usa `update`.",
		foreign: (folder) =>
			`In ${folder} c'è già qualcosa che non ha messo Vera, e non lo tocco: scegli un'altra cartella con --programs o --data.`,
		notInstalled: "Vera non è installata.",
		plan: (data, programs) =>
			`Installo Vera per te sola/o, senza password di amministratore.\n  Dati:      ${data}\n  Programmi: ${programs}\nLa prima volta compilo tutto: ci vogliono diversi minuti.`,
		proceed: "Procedo? [s/N] ",
		yes: /^s(i|ì)?$/i,
		step: (what) => `\n▸ ${what}`,
		build: "Compilo Vera",
		sign: "Firmo Vera con il tuo certificato",
		noIdentity: "Nel tuo portachiavi non trovo il certificato «Developer ID Application» chiesto con --sign.",
		unsigned: (why) => `La firma non è riuscita: ${why}`,
		postgres: "Preparo il database",
		start: "Avvio Vera",
		first: "Si apre Vera: scrivi il tuo nome e premi Entra.",
		email: (given) => `"${given}" non è un indirizzo email.`,
		back: "Ci sono già i tuoi dati: apri Vera e premi il pulsante con il tuo nome.",
		done: (programs) => `Fatto. Per stato, log e rimozione: "${programs}/vera" status | logs | remove`,
		updating: "Aggiorno Vera",
		updated: "Vera è aggiornata.",
		keychain:
			"Alla prima apertura macOS può chiedere il permesso di usare il portachiavi: scrivi la password del Mac e scegli «Consenti sempre».",
		failed: (why) => `L'aggiornamento non è riuscito: ${why}\nRimetto la versione di prima…`,
		restored: "Ho rimesso la versione di prima, con i dati di prima dell'aggiornamento.",
		half: "Un aggiornamento precedente è rimasto a metà: rimetto la versione di prima.",
		keep: "Tengo le conversazioni (database e chiavi) per una futura installazione? [s/n] ",
		keepHow: "Rispondi s o n, oppure usa --keep-conversations o --delete-everything.",
		removed: "Vera è stata rimossa.",
		kept: (data) => `Le conversazioni sono rimaste in ${data}: una nuova installazione le ritrova.`,
		work: (folder) => `La cartella degli agenti, ${folder}, è tua e non l'ho toccata.`,
		low: "Il disco è quasi pieno: Vera può smettere di salvare. Libera spazio.",
		stopped: (why) => `Mi sono fermato, quello che c'era funziona come prima: ${why}`,
		copyFailed: "La copia di oggi del database non è riuscita.",
		copiesHold:
			"le copie si aprono con secrets/master.keys, che sta nella stessa cartella: chi ha la cartella ha tutto",
		copied: (file) => `Copia del database: ${file}`,
		development:
			"accesso per lo sviluppo: ACCESO — la pagina di accesso manda il codice anche a un programma di questo Mac che lo chiede",
		restoredFrom: (file) => `Database ripristinato da ${file}.`,
		report: (file) => `Log raccolti in ${file}. Guardali prima di mandarli.`,
	},
	en: {
		notMac: "This install is for the Mac.",
		need: (what, how) => `${what} is needed, and is neither in PATH nor in the usual places. ${how}`,
		nobody: "Nobody is signed in at the screen of this Mac: sign in with your user, then try again.",
		unasked: "There is nobody to ask here: use --yes.",
		disk: (free, need) => `The disk is almost full: ${free} GB free, ${need} needed.`,
		port: (port) => `Port ${port} is used by another program: choose another with --port.`,
		installed: "Vera is installed already: update it with `update`.",
		foreign: (folder) =>
			`${folder} holds something Vera did not put there, and it is left alone: choose another folder with --programs or --data.`,
		notInstalled: "Vera is not installed.",
		plan: (data, programs) =>
			`I install Vera for you alone, with no administrator password.\n  Data:     ${data}\n  Programs: ${programs}\nThe first time everything is compiled: it takes several minutes.`,
		proceed: "Go on? [y/N] ",
		yes: /^y(es)?$/i,
		step: (what) => `\n▸ ${what}`,
		build: "Building Vera",
		sign: "Signing Vera with your certificate",
		noIdentity: "Your keychain holds no “Developer ID Application” certificate as asked with --sign.",
		unsigned: (why) => `The signature did not work: ${why}`,
		postgres: "Getting the database ready",
		start: "Starting Vera",
		first: "Vera opens: type your name and press Enter.",
		email: (given) => `"${given}" is not an email address.`,
		back: "Your data is here already: open Vera and press the button with your name.",
		done: (programs) => `Done. For status, logs and removal: "${programs}/vera" status | logs | remove`,
		updating: "Updating Vera",
		updated: "Vera is up to date.",
		keychain:
			"At its first opening macOS may ask to let Vera use the keychain: type the password of your Mac and choose “Always Allow”.",
		failed: (why) => `The update did not work: ${why}\nPutting the version before back…`,
		restored: "The version before is back, with the data as it was before the update.",
		half: "An update before this one stopped half way: putting the version before back.",
		keep: "Keep the conversations (database and keys) for a later install? [y/n] ",
		keepHow: "Answer y or n, or use --keep-conversations or --delete-everything.",
		removed: "Vera is removed.",
		kept: (data) => `The conversations stay in ${data}: a new install finds them again.`,
		work: (folder) => `The folder of the agents, ${folder}, is yours and was not touched.`,
		low: "The disk is almost full: Vera may stop saving. Free some room.",
		stopped: (why) => `I stopped, and what was there works as before: ${why}`,
		copyFailed: "Today's copy of the database did not work.",
		copiesHold: "the copies open with secrets/master.keys, kept in the same folder: whoever has the folder has all",
		copied: (file) => `Copy of the database: ${file}`,
		development: "development sign-in: ON — the sign-in page also sends its code to a program of this Mac that asks",
		restoredFrom: (file) => `Database restored from ${file}.`,
		report: (file) => `Logs gathered in ${file}. Read them before you send them.`,
	},
};

/** Italian when the terminal or the first language of the Mac is, English otherwise. */
function language() {
	if (/^it/.test(process.env.LC_ALL || process.env.LANG || "")) return "it";
	const apple = spawnSync("defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8" }).stdout ?? "";
	return /^\(\s*"?it/.test(apple.trim()) ? "it" : "en";
}
let say = WORDS.en;

// ---- Running programs.

/** Runs a program, its output shown; throws when it fails. */
const run = (program, args, options = {}) => execFileSync(program, args, { stdio: "inherit", ...options });
/** What a program printed; throws when it fails. */
const out = (program, args, options = {}) =>
	execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
/** Whether a program ran well, saying nothing. */
const ok = (program, args, options = {}) => spawnSync(program, args, { stdio: "ignore", ...options }).status === 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A value as `sh` reads it whole. */
const quoted = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const exists = (file) => fs.existsSync(file);
const remove = (file) => fs.rmSync(file, { recursive: true, force: true });
const write = (file, text, mode = 0o600) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text, { mode });
	fs.chmodSync(file, mode);
};
/** What marks a folder of programs as made here, which alone may be deleted. */
const MADE = ".made-by-vera";
/** Whether `folder` can be written over or deleted: it is not there, holds nothing, or holds `mark`. */
function ours(folder, mark) {
	const found = fs.lstatSync(folder, { throwIfNoEntry: false });
	if (!found) return true;
	if (!found.isDirectory()) return false;
	return fs.readdirSync(folder).every((one) => one === ".DS_Store") || exists(path.join(folder, mark));
}
/** Every folder of programs of an install: the one in use, the one being built and the one before. */
const programFolders = (cfg) => [cfg.programs, `${cfg.programs}.next`, `${cfg.programs}.previous`];
const freeBytes = (folder) => {
	let at = folder;
	while (!exists(at)) at = path.dirname(at);
	const { bavail, bsize } = fs.statfsSync(at);
	return bavail * bsize;
};
const gb = (bytes) => (bytes / GB).toFixed(1);

// ---- What is installed, and where.

/** The one agent of launchd, named as the app. */
const agentFile = (cfg) => path.join(AGENTS, `${cfg.id}.plist`);
const pg = (cfg, program) => path.join(cfg.programs, "postgres/bin", program);
// What runs all the time is named as a person reads it in Activity Monitor.
const databaseProgram = (cfg) => pg(cfg, "Vera database");
const serverProgram = (cfg) => path.join(cfg.programs, "bin/Vera server");
const accountsProgram = (cfg) => path.join(cfg.programs, "bin/Vera accounts");
const appBundle = (cfg, programs = cfg.programs) => path.join(programs, "Vera.app");
const appProgram = (cfg) => path.join(appBundle(cfg), "Contents/MacOS/Vera");
const runnerProgram = (cfg) => path.join(appBundle(cfg), "Contents/MacOS/vera-runner");
const runnerData = (cfg) => path.join(cfg.data, "runner");
/** Where the supervisor, the runner and the app speak: what runs, what is wrong, whether the runner is held. */
const control = (cfg) => path.join(cfg.data, "supervisor");
/** Where the app is let in with no account, in a folder that only its person opens: the app is built to look here. */
const ownerSocket = (cfg) => path.join(cfg.data, "owner/sock");
/** What runs a command of the runner, which then makes no service of its own. */
const runnerEnv = (cfg) => ({ ...process.env, VERA_SUPERVISOR: control(cfg) });
const secretsFile = (cfg) => path.join(cfg.data, "secrets/secrets.json");
const joined = (cfg) => exists(path.join(runnerData(cfg), "token"));
/** What the supervisor runs, in the order it starts them. */
const SERVICES = ["database", "server", "accounts", "runner", "app"];

function config(options) {
	const data = path.resolve(options.data ?? path.join(HOME, "Library/Application Support/Vera"));
	const file = path.join(data, "install.json");
	const kept = exists(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
	const port = Number(options.port ?? kept?.port ?? 18740);
	return {
		data,
		programs: path.resolve(options.programs ?? kept?.programs ?? path.join(HOME, "Applications/Vera")),
		id: options.id ?? kept?.id ?? "com.letsrebase.vera",
		port,
		ports: { server: port, accounts: port + 1, postgres: port + 2 },
		source: path.resolve(
			options.source ??
				(exists(path.join(HERE, "../../Cargo.toml")) ? path.join(HERE, "../..") : (kept?.source ?? ".")),
		),
		lang: kept?.lang ?? language(),
		sign: options.sign ?? kept?.sign,
		// Off unless asked for, and then kept by the updates until it is taken back.
		developmentSignIn: options["no-development-sign-in"]
			? false
			: (options["development-sign-in"] ?? kept?.developmentSignIn ?? false),
		// The address of the person of this Mac, for their account, when they gave one.
		ownerEmail: kept?.ownerEmail,
		// Made since an install lets its person in with no account.
		door: !!kept?.door,
		installed: !!kept && !kept.removed,
		// An install that stopped half way is finished by running it again.
		unfinished: !!kept?.unfinished,
	};
}

function keepConfig(cfg, more = {}) {
	const { data, programs, id, port, source, lang, sign, developmentSignIn, door, ownerEmail } = cfg;
	const kept = { data, programs, id, port, source, lang, sign, developmentSignIn, door, ownerEmail };
	write(path.join(data, "install.json"), `${JSON.stringify({ ...kept, ...more }, null, "\t")}\n`);
}

function secrets(cfg) {
	const file = secretsFile(cfg);
	if (exists(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
	const key = () => randomBytes(32).toString("base64url");
	const made = { postgres: key(), gate: key(), app: key(), keys: key(), accounts: key() };
	write(file, JSON.stringify(made));
	write(path.join(cfg.data, "secrets/master.keys"), `${randomBytes(32).toString("base64")}\n`);
	return made;
}

/** What the server takes from its environment. */
function serverEnv(cfg) {
	const held = secrets(cfg);
	return {
		VERA_DATABASE: `postgres://127.0.0.1:${cfg.ports.postgres}/vera`,
		VERA_GATE_PASSWORD: held.gate,
		VERA_APP_PASSWORD: held.app,
		VERA_KEYS_PASSWORD: held.keys,
		VERA_URL: `http://localhost:${cfg.ports.server}`,
		VERA_ACCOUNTS_URL: `http://127.0.0.1:${cfg.ports.accounts}`,
		VERA_ACCOUNTS_SECRET: held.accounts,
		VERA_MASTER_KEYS: path.join(cfg.data, "secrets/master.keys"),
		VERA_OWNER_SOCKET: ownerSocket(cfg),
		...(cfg.ownerEmail && { VERA_OWNER_EMAIL: cfg.ownerEmail }),
		...(cfg.developmentSignIn && { VERA_DEVELOPMENT_SIGN_IN: "true" }),
	};
}

const pgEnv = (cfg) => ({ ...process.env, PGPASSWORD: secrets(cfg).postgres });
const pgWhere = (cfg) => ["-h", "127.0.0.1", "-p", String(cfg.ports.postgres), "-U", "postgres"];
const sql = (cfg, database, query) =>
	out(pg(cfg, "psql"), [...pgWhere(cfg), "-d", database, "-tAc", query], { env: pgEnv(cfg) });

// ---- What the supervisor runs, and the one agent that runs it.

/** Lines of `NAME=value`, as the supervisor reads them. */
const lines = (values) =>
	Object.entries(values)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");

/** Writes what the supervisor runs, read by its person alone: it holds the password of the database. */
function writeServices(cfg) {
	const held = secrets(cfg);
	const env = (name) => path.join(cfg.data, "secrets", `${name}.env`);
	const log = (name) => path.join(cfg.data, "logs", `${name}.log`);
	const at = pgWhere(cfg);
	const serves = (url) => ["/usr/bin/curl", "-sf", "--max-time", "2", "-o", "/dev/null", url];
	write(env("server"), lines(serverEnv(cfg)));
	write(env("accounts"), lines({ VERA_ACCOUNTS_SECRET: held.accounts, VERA_ACCOUNTS_PORT: cfg.ports.accounts }));
	const runner = runnerData(cfg);
	const speaks = (file) => path.join(control(cfg), file);
	fs.mkdirSync(control(cfg), { recursive: true, mode: 0o700 });
	// There before the server is: by it the app knows that it is let in this way. Put back by a copy, or with something
	// else in its place, it is made the person's alone again.
	const door = path.dirname(ownerSocket(cfg));
	if (exists(door) && !fs.lstatSync(door).isDirectory()) fs.rmSync(door);
	fs.mkdirSync(door, { recursive: true, mode: 0o700 });
	fs.chmodSync(door, 0o700);
	const spec = {
		control: control(cfg),
		services: [
			{
				name: "database",
				program: databaseProgram(cfg),
				args: ["-D", path.join(cfg.data, "postgres")],
				// A fast stop: asked to terminate, Postgres waits for every client to leave.
				interrupt: true,
				ready: [pg(cfg, "pg_isready"), "-q", ...at],
				log: log("postgres"),
			},
			{
				name: "server",
				program: serverProgram(cfg),
				args: ["serve", "--listen", `127.0.0.1:${cfg.ports.server}`, "--listen", `[::1]:${cfg.ports.server}`],
				env_file: env("server"),
				ready: serves(`http://127.0.0.1:${cfg.ports.server}/health`),
				log: log("server"),
			},
			{
				name: "accounts",
				program: accountsProgram(cfg),
				args: ["src/main.ts"],
				cwd: path.join(cfg.programs, "accounts"),
				env_file: env("accounts"),
				log: log("accounts"),
			},
			{
				// There once this computer is connected, and down while the runner says so.
				name: "runner",
				program: path.join(runner, "bin/Vera"),
				args: ["work", "--data", runner],
				// The ports of Vera here, which the runner closes to every job.
				env: { VERA_SUPERVISOR: control(cfg), VERA_SERVICE_PORTS: Object.values(cfg.ports).join(",") },
				env_file: speaks("runner.env"),
				when: [speaks("runner.env"), path.join(runner, "token")],
				unless: speaks("runner.held"),
				may_end: true,
				pid_file: speaks("runner.pid"),
				log: path.join(runner, "log/runner.log"),
			},
			// Opened at login and again after a crash. It stays closed once its person quits it.
			{ name: "app", program: appProgram(cfg), may_end: true, log: log("app") },
		],
		backup: {
			dir: path.join(cfg.data, "backups"),
			program: pg(cfg, "pg_dump"),
			args: ["-Fc", ...at],
			database: "vera",
			env: { PGPASSWORD: held.postgres },
			keep: 7,
		},
		logs: [log("vera")],
	};
	write(path.join(cfg.data, "secrets/services.json"), JSON.stringify(spec, null, "\t"));
	// The one way in for the person, whatever happened to the sources.
	write(
		path.join(cfg.programs, "vera"),
		`#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(path.join(cfg.programs, "tools/vera.mjs"))} "$@" --data ${quoted(cfg.data)}\n`,
		0o700,
	);
}

const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const strings = (values) => `<array>${values.map((one) => `<string>${xml(one)}</string>`).join("")}</array>`;

/** A file of launchd: its keys, then what is said in `log`. */
const launchd = (label, args, log, more) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key>${strings(args)}
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
<key>RunAtLoad</key><true/>
${more}
</dict>
</plist>
`;

/**
 * The agent: started at login and again whenever it ends. The system lists it under the app named here, when both are
 * signed by the same developer; otherwise by the name of its program, which is the same.
 */
const plist = (cfg) =>
	launchd(
		cfg.id,
		[appProgram(cfg), "services", "--data", cfg.data],
		path.join(cfg.data, "logs/vera.log"),
		`<key>AssociatedBundleIdentifiers</key>${strings([cfg.id])}
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>ExitTimeOut</key><integer>120</integer>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>ProcessType</key><string>Interactive</string>`,
	);

/** What launchd says of an agent: `undefined` when it is not loaded. */
function agent(label) {
	const printed = spawnSync("launchctl", ["print", `${DOMAIN}/${label}`], { encoding: "utf8" });
	if (printed.status !== 0) return undefined;
	const value = (key) => printed.stdout.match(new RegExp(`^\\t${key} = (.*)$`, "m"))?.[1];
	return { state: value("state"), pid: value("pid"), exit: value("last exit code") };
}

/** Loads a file of launchd, which right after it was stopped may still be letting go of it. */
async function bootstrap(file, label) {
	for (let i = 0; ; i++) {
		const done = spawnSync("launchctl", ["bootstrap", DOMAIN, file], { encoding: "utf8" });
		if (done.status === 0) return;
		if (i > 20) throw new Error(`launchctl bootstrap ${label}: ${done.stderr.trim()}`);
		await sleep(500);
	}
}

const LSREGISTER =
	"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/** Starts the supervisor, and leaves a running one as it is. */
async function start(cfg) {
	const file = agentFile(cfg);
	write(file, plist(cfg), 0o644);
	// Where the system finds the name and the icon of the item.
	ok(LSREGISTER, ["-f", appBundle(cfg)]);
	if (!agent(cfg.id)) await bootstrap(file, cfg.id);
}

/** Stops the supervisor, which stops what it runs, in order. */
async function stop(cfg) {
	if (!agent(cfg.id)) return;
	ok("launchctl", ["bootout", `${DOMAIN}/${cfg.id}`]);
	for (let i = 0; agent(cfg.id); i++) {
		if (i > 650) throw new Error(`${cfg.id} did not stop`);
		await sleep(200);
	}
}

/** Ends the app's own processes, however they were started: only programs of this install. */
function endApp(cfg) {
	const under = path.join(appBundle(cfg), "Contents/MacOS/");
	for (const line of out("ps", ["-axo", "pid=,comm="]).split("\n")) {
		const [, pid, command] = line.match(/^\s*(\d+)\s+(.*)$/) ?? [];
		if (command?.startsWith(under) && !command.endsWith("/vera-runner")) process.kill(Number(pid));
	}
}

async function stopAll(cfg) {
	await stop(cfg);
	endApp(cfg);
}

async function until(what, holds, seconds = 60) {
	for (let i = 0; i < seconds * 2; i++) {
		if (await holds()) return;
		await sleep(500);
	}
	throw new Error(what);
}

const answers = async (url) => {
	try {
		return (await fetch(url, { signal: AbortSignal.timeout(2000) })).status;
	} catch {
		return undefined;
	}
};

/** What the supervisor says runs, by name: its process, or nothing. */
function running(cfg) {
	try {
		return JSON.parse(fs.readFileSync(path.join(control(cfg), "state.json"), "utf8"));
	} catch {
		return {};
	}
}

/** Runs `work` with the database up: the supervisor's, or one of its own for the time of it. */
async function withDatabase(cfg, work) {
	if (ok(pg(cfg, "pg_isready"), ["-q", ...pgWhere(cfg)])) return work();
	const at = ["-D", path.join(cfg.data, "postgres"), "-w"];
	run(pg(cfg, "pg_ctl"), [...at, "-l", path.join(cfg.data, "logs/postgres.log"), "start"], { stdio: "ignore" });
	try {
		return await work();
	} finally {
		run(pg(cfg, "pg_ctl"), [...at, "-m", "fast", "stop"], { stdio: "ignore" });
	}
}

/** Makes the database and brings it up to date. */
function migrate(cfg) {
	if (sql(cfg, "postgres", "select 1 from pg_database where datname = 'vera'") !== "1")
		run(pg(cfg, "createdb"), [...pgWhere(cfg), "vera"], { env: pgEnv(cfg) });
	const admin = `postgres://postgres:${secrets(cfg).postgres}@127.0.0.1:${cfg.ports.postgres}/vera`;
	run(serverProgram(cfg), ["migrate"], {
		env: { ...process.env, ...serverEnv(cfg), VERA_ADMIN_DATABASE: admin },
	});
}

/** Brings the database up to date, then starts everything; throws when any part does not come up. */
async function startAll(cfg) {
	await withDatabase(cfg, () => migrate(cfg));
	// The runner of this version takes the place of the one before, and is started with the rest.
	if (joined(cfg)) run(runnerProgram(cfg), ["install", "--data", runnerData(cfg)], { env: runnerEnv(cfg) });
	await start(cfg);
	await until(
		"the server did not start",
		async () => (await answers(`http://127.0.0.1:${cfg.ports.server}/health`)) === 200,
	);
	await until(
		"the account service did not start",
		async () => !!(await answers(`http://127.0.0.1:${cfg.ports.accounts}/`)),
	);
	if (joined(cfg)) {
		await until("the runner did not connect", () =>
			ok(runnerProgram(cfg), ["status", "--data", runnerData(cfg)], { env: runnerEnv(cfg) }),
		);
		await until("the runner did not start", () => !!running(cfg).runner);
	}
	await until("the app did not start", () => !!running(cfg).app);
	// A program that cannot start ends at once and is started again, as another process.
	const first = running(cfg);
	await sleep(8000);
	const later = running(cfg);
	for (const [name, pid] of Object.entries(first))
		if (pid && later[name] !== pid) throw new Error(`${name} does not stay up`);
}

// ---- Signing with the person's own certificate, when asked.

/**
 * The Developer ID certificate to sign with, as its hash: the one asked for, or with `auto` the one of the keychain
 * that ends last. Nothing when the keychain has none such. Listing them needs no key, so it works over SSH.
 */
function identity(asked) {
	const listed = out("security", ["find-identity", "-v", "-p", "codesigning"]);
	const mine = [...listed.matchAll(/([0-9A-F]{40}) "Developer ID Application:/g)].map((found) => found[1]);
	if (asked !== "auto") return mine.find((hash) => hash === asked.toUpperCase());
	const certificates = out("security", ["find-certificate", "-a", "-p", "-c", "Developer ID Application"], {
		maxBuffer: 1 << 24,
	});
	return certificates
		.split(/(?<=-----END CERTIFICATE-----)/)
		.filter((pem) => pem.includes("BEGIN"))
		.map((pem) => new X509Certificate(pem.trim()))
		.map((certificate) => ({
			hash: certificate.fingerprint.replaceAll(":", ""),
			ends: Date.parse(certificate.validTo),
		}))
		.filter((certificate) => mine.includes(certificate.hash))
		.sort((a, b) => b.ends - a.ends)[0]?.hash;
}

/**
 * Runs a program in the session of the person's screen, where the key of their certificate opens: in a shell over SSH
 * it does not. A job of launchd for this once, its file outside LaunchAgents: nothing of it stays.
 */
async function onScreen(cfg, args) {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), "vera-sign-"));
	const label = `${cfg.id}.sign`;
	const file = path.join(folder, "job.plist");
	const said = path.join(folder, "said");
	write(file, launchd(label, args, said, ""));
	try {
		ok("launchctl", ["bootout", `${DOMAIN}/${label}`]);
		await bootstrap(file, label);
		// It ends by itself; a question of the system left unanswered is not waited for without end.
		await until("the signature did not end", () => /^\d+$/.test(agent(label)?.exit ?? ""), 900);
		return { ok: agent(label)?.exit === "0", said: exists(said) ? fs.readFileSync(said, "utf8").trim() : "" };
	} finally {
		ok("launchctl", ["bootout", `${DOMAIN}/${label}`]);
		remove(folder);
	}
}

/** Whether `file` is a program or a library of the Mac. */
function machO(file) {
	const head = Buffer.alloc(8);
	const open = fs.openSync(file, "r");
	const read = fs.readSync(open, head, 0, head.length, 0);
	fs.closeSync(open);
	if (read < head.length) return false;
	// One architecture, or several: those begin as a class of Java does, which has a larger number after.
	return head.readUInt32LE(0) === 0xfeedfacf || (head.readUInt32BE(0) === 0xcafebabe && head.readUInt32BE(4) < 20);
}

/** Every program and library under `folder`, no link followed. */
const machOs = (folder) =>
	fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const at = path.join(folder, entry.name);
		if (entry.isDirectory()) return machOs(at);
		return entry.isFile() && machO(at) ? [at] : [];
	});

/** One call of `codesign`, again when the timestamp service of Apple does not answer. */
async function signOne(args) {
	for (let i = 1; ; i++) {
		const code = await new Promise((resolve) =>
			spawn("/usr/bin/codesign", args, { stdio: "inherit" }).on("close", resolve),
		);
		if (code === 0) return;
		if (i === 3) throw new Error(`codesign ${args.at(-1)}: exit ${code}`);
		await sleep(2000 * i);
	}
}

/**
 * Signs every program and library of the programs in `stage`, inside out, with the hardened runtime and a secure
 * timestamp. Each program has a name of its own under the app's, which stays the same from a build to the next: what
 * the person allowed once, the keychain and their folders, stays allowed.
 */
async function codesign(stage, hash, id) {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), "vera-entitlements-"));
	// The JavaScript of the account service is compiled while it runs. Nothing else needs more than the runtime gives.
	const jit = path.join(folder, "jit.plist");
	write(
		jit,
		`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>\n`,
	);
	// Several at once: each waits for its own timestamp.
	const sign = async (files, more = []) => {
		const left = [...files];
		const one = async () => {
			for (let file = left.shift(); file; file = left.shift())
				await signOne(["--force", "--options", "runtime", "--timestamp", "--sign", hash, ...more, file]);
		};
		await Promise.all(Array.from({ length: 8 }, one));
	};
	const as = (name) => ["--identifier", `${id}.${name}`];
	const at = { programs: stage };
	await sign([...machOs(path.join(stage, "accounts")), ...machOs(path.join(stage, "postgres/lib"))]);
	await sign(machOs(path.join(stage, "postgres/bin")), as("database"));
	await sign([serverProgram(at)], as("server"));
	await sign([accountsProgram(at)], [...as("accounts"), "--entitlements", jit]);
	await sign([path.join(appBundle(at), "Contents/MacOS/vera-runner")], as("runner"));
	await sign([appBundle(at)]);
	run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle(at)]);
	remove(folder);
}

/** Signs what was just built, when the person asked for their certificate. */
async function signed(cfg, stage) {
	const hash = identity(cfg.sign);
	console.log(say.step(say.sign));
	const script = fileURLToPath(import.meta.url);
	const done = await onScreen(cfg, [process.execPath, script, "codesign", stage, "--sign", hash, "--id", cfg.id]);
	// Neither the person's name nor their certificate goes in a log.
	const said = done.said
		.replaceAll(hash, "<certificate>")
		.replace(/Developer ID Application:[^"\n]*/g, "<certificate>");
	if (!done.ok) throw new Stop(say.unsigned(said.split("\n").slice(-5).join("\n")));
}

// ---- Building and laying out.

/**
 * The Node to run the installer with: this one, or a newer one found where they are usually kept. The shell of an SSH
 * session often has an old one first.
 */
function node() {
	const recent = (version) => Number(version.replace(/^v/, "").split(".")[0]) >= NODE_MAJOR;
	if (recent(process.versions.node)) return process.execPath;
	const places = [...(process.env.PATH ?? "").split(path.delimiter), ...PLACES];
	return places
		.map((folder) => path.join(folder, "node"))
		.find((file) => {
			const said = spawnSync(file, ["--version"], { encoding: "utf8" });
			return said.status === 0 && recent(said.stdout);
		});
}

function preflight(cfg) {
	if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch)) throw new Stop(say.notMac);
	// The services and the app are started in the session of the screen.
	if (!ok("launchctl", ["print", DOMAIN])) throw new Stop(say.nobody);
	const needs = [
		["pnpm", ["--version"], "npm install -g pnpm"],
		["cargo", ["--version"], "https://rustup.rs"],
		["xcode-select", ["-p"], "xcode-select --install"],
	];
	for (const [program, args, how] of needs) if (!ok(program, args)) throw new Stop(say.need(program, how));
	if (cfg.sign && !identity(cfg.sign)) throw new Stop(say.noIdentity);
	if (freeBytes(cfg.source) < BUILD_NEEDS) throw new Stop(say.disk(gb(freeBytes(cfg.source)), gb(BUILD_NEEDS)));
}

/** Whether something listens on the socket at `file`. */
const listens = (file) =>
	new Promise((resolve) => {
		const socket = net.connect({ path: file }, () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});

const portFree = (port, host) =>
	new Promise((resolve) => {
		const server = net.createServer();
		server.once("error", (error) => resolve(error.code === "EADDRNOTAVAIL"));
		server.listen(port, host, () => server.close(() => resolve(true)));
	});

async function postgres(cfg, stage) {
	const [arch, hash] = POSTGRES[process.arch];
	const to = path.join(stage, "postgres");
	const here = path.join(cfg.programs, "postgres");
	const version = (folder) =>
		exists(path.join(folder, "VERSION")) ? fs.readFileSync(path.join(folder, "VERSION"), "utf8") : "";
	if (version(here) === POSTGRES.version) return fs.cpSync(here, to, { recursive: true, verbatimSymlinks: true });
	const name = `postgresql-${POSTGRES.version}-${arch}-apple-darwin`;
	const url = `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES.version}/${name}.tar.gz`;
	const got = await fetch(url);
	if (!got.ok) throw new Stop(`${url}: ${got.status}`);
	const bytes = Buffer.from(await got.arrayBuffer());
	if (createHash("sha256").update(bytes).digest("hex") !== hash)
		throw new Stop(`${url}: not the file this installer takes`);
	const archive = path.join(stage, "postgres.tar.gz");
	fs.writeFileSync(archive, bytes);
	run("tar", ["-xzf", archive, "-C", stage]);
	fs.renameSync(path.join(stage, name), to);
	remove(archive);
	fs.writeFileSync(path.join(to, "VERSION"), POSTGRES.version);
}

/** Builds everything from the sources into `stage`, laid out as the programs folder. */
async function build(cfg, stage) {
	const at = { cwd: cfg.source };
	if (!ours(stage, MADE)) throw new Stop(say.foreign(stage));
	remove(stage);
	fs.mkdirSync(path.join(stage, "bin"), { recursive: true });
	write(path.join(stage, MADE), "");
	run("pnpm", ["install", "--frozen-lockfile"], at);
	run("cargo", ["build", "--release", "--locked", "-p", "vera-server", "-p", "vera-runner"], at);
	const target = JSON.parse(
		out("cargo", ["metadata", "--format-version", "1", "--no-deps"], { ...at, maxBuffer: 1 << 26 }),
	).target_directory;
	const triple = out("rustc", ["-vV"], at).match(/^host: (.*)$/m)[1];
	const sidecars = path.join(cfg.source, "apps/app/src-tauri/binaries");
	fs.mkdirSync(sidecars, { recursive: true });
	fs.copyFileSync(path.join(target, "release/vera-runner"), path.join(sidecars, `vera-runner-${triple}`));
	// The runner goes inside the app, beside it; the app signs in to this server and keeps everything in this folder.
	const override = {
		identifier: cfg.id,
		bundle: { externalBin: ["binaries/vera-runner"], macOS: { signingIdentity: "-" } },
	};
	run("pnpm", ["--filter", "@vera/app", "tauri", "build", "--bundles", "app", "--config", JSON.stringify(override)], {
		...at,
		env: { ...process.env, VERA_SERVER: `http://localhost:${cfg.ports.server}`, VERA_DATA_HOME: cfg.data },
	});
	run("ditto", [path.join(target, "release/bundle/macos/Vera.app"), appBundle(cfg, stage)]);
	fs.copyFileSync(path.join(target, "release/vera-server"), serverProgram({ programs: stage }));
	const accounts = path.join(stage, "accounts");
	run("pnpm", ["--filter", "@vera/accounts", "deploy", "--prod", "--legacy", accounts], at);
	remove(path.join(accounts, "test"));
	// The program of the service, under the name it runs as.
	const bun = fs.realpathSync(path.join(accounts, "node_modules/bun/bin/bun.exe"));
	fs.copyFileSync(bun, accountsProgram({ programs: stage }), fs.constants.COPYFILE_FICLONE);
	fs.rmSync(bun);
	await postgres(cfg, stage);
	// Postgres finds its files from where its program is: the same folder, another name.
	fs.copyFileSync(
		pg({ programs: stage }, "postgres"),
		databaseProgram({ programs: stage }),
		fs.constants.COPYFILE_FICLONE,
	);
	const tools = path.join(stage, "tools");
	fs.mkdirSync(tools, { recursive: true });
	for (const file of ["vera.mjs", "redact.mjs"])
		fs.copyFileSync(path.join(cfg.source, "scripts/mac", file), path.join(tools, file));
	if (cfg.sign) await signed(cfg, stage);
}

function database(cfg) {
	const folder = path.join(cfg.data, "postgres");
	if (!exists(path.join(folder, "PG_VERSION"))) {
		const password = path.join(cfg.data, "secrets/postgres.password");
		write(password, secrets(cfg).postgres);
		run(
			pg(cfg, "initdb"),
			[
				"-D",
				folder,
				"-U",
				"postgres",
				`--pwfile=${password}`,
				"--auth=scram-sha-256",
				"--encoding=UTF8",
				"--locale=C",
				"--locale-provider=builtin",
				"--builtin-locale=C.UTF-8",
			],
			{ stdio: ["ignore", "ignore", "inherit"] },
		);
		remove(password);
		fs.appendFileSync(path.join(folder, "postgresql.conf"), "\ninclude = 'vera.conf'\n");
	}
	// Small, on this machine only, and with no value of anybody's in its log.
	write(
		path.join(folder, "vera.conf"),
		`listen_addresses = '127.0.0.1'
port = ${cfg.ports.postgres}
unix_socket_directories = ''
shared_buffers = 64MB
max_connections = 60
log_error_verbosity = terse
log_min_error_statement = panic
log_min_messages = warning
`,
	);
}

/** A failure that is said as it is, with no trace. */
class Stop extends Error {}

async function ask(question) {
	if (!process.stdin.isTTY) throw new Stop(say.unasked);
	const line = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await line.question(question)).trim();
	} finally {
		line.close();
	}
}

// ---- The commands.

/** Whether nobody has got in yet: asked before anything starts, since the app opens as soon as it can. */
const nobodyYet = (cfg) =>
	withDatabase(cfg, () => {
		migrate(cfg);
		return sql(cfg, "vera", "select count(*) from account") === "0";
	});

/** The app is forgotten by the system's list of apps, with the copies of it made on the way. */
function unregister(cfg) {
	for (const folder of programFolders(cfg))
		if (exists(appBundle(cfg, folder))) ok(LSREGISTER, ["-u", appBundle(cfg, folder)]);
}

async function install(cfg, options) {
	const email = options.email?.trim();
	if (email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Stop(say.email(email));
	preflight(cfg);
	if (cfg.installed && !cfg.unfinished) {
		// Installed, and nobody got in yet: run again, it takes the address again.
		if (!(await nobodyYet(cfg))) {
			await startAll(cfg);
			throw new Stop(say.installed);
		}
		if (email) {
			cfg.ownerEmail = email;
			keepConfig(cfg);
			// The server takes it as it starts.
			await stopAll(cfg);
			writeServices(cfg);
		}
		await startAll(cfg);
		console.log(say.step(say.first));
		console.log(say.done(cfg.programs));
		return;
	}
	// What an install that stopped half way left running is its own, and holds its ports.
	if (cfg.unfinished) await stopAll(cfg);
	for (const port of Object.values(cfg.ports))
		for (const host of ["127.0.0.1", "::1"]) if (!(await portFree(port, host))) throw new Stop(say.port(port));
	// Nothing Vera did not make is written over, now or deleted later.
	for (const folder of programFolders(cfg)) if (!ours(folder, MADE)) throw new Stop(say.foreign(folder));
	if (!ours(cfg.data, "install.json")) throw new Stop(say.foreign(cfg.data));
	console.log(say.plan(cfg.data, cfg.programs));
	if (!options.yes && !say.yes.test(await ask(say.proceed))) return;
	fs.mkdirSync(cfg.data, { recursive: true, mode: 0o700 });
	fs.chmodSync(cfg.data, 0o700);
	keepConfig(cfg, { unfinished: true });
	fs.mkdirSync(path.join(cfg.data, "logs"), { recursive: true });

	console.log(say.step(say.build));
	const stage = `${cfg.programs}.next`;
	await build(cfg, stage);
	remove(cfg.programs);
	fs.mkdirSync(path.dirname(cfg.programs), { recursive: true });
	fs.renameSync(stage, cfg.programs);

	console.log(say.step(say.postgres));
	database(cfg);
	cfg.door = true;
	if (email) cfg.ownerEmail = email;
	writeServices(cfg);
	const first = await nobodyYet(cfg);
	console.log(say.step(say.start));
	await startAll(cfg);
	keepConfig(cfg);

	console.log(say.step(first ? say.first : say.back));
	// A signed app is let read what it wrote, also after an update.
	if (!cfg.sign) console.log(say.keychain);
	console.log(say.done(cfg.programs));
}

const marker = (cfg) => path.join(cfg.data, MARKER);
const before = (cfg) => path.join(cfg.data, "before-update");
/** A copy that shares its blocks with the original on APFS: quick, and no room until one of the two changes. */
const clone = (from, to) => run("cp", ["-Rcp", from, to]);

/** Puts back the programs and the data of before an update that did not end. */
async function rollBack(cfg) {
	const { copied } = JSON.parse(fs.readFileSync(marker(cfg), "utf8"));
	await stopAll(cfg);
	const previous = `${cfg.programs}.previous`;
	if (exists(previous)) {
		remove(cfg.programs);
		fs.renameSync(previous, cfg.programs);
	}
	if (copied) {
		for (const what of ["postgres", "secrets"]) {
			const kept = path.join(before(cfg), what);
			if (!exists(kept)) continue;
			const now = path.join(cfg.data, what);
			remove(`${now}.failed`);
			if (exists(now)) fs.renameSync(now, `${now}.failed`);
			fs.renameSync(kept, now);
			remove(`${now}.failed`);
		}
	}
	remove(marker(cfg));
	await startAll(cfg);
	remove(before(cfg));
}

async function update(cfg) {
	if (!cfg.installed) throw new Stop(say.notInstalled);
	preflight(cfg);
	if (exists(marker(cfg))) {
		console.log(say.half);
		await rollBack(cfg);
	}
	console.log(say.step(say.updating));
	const stage = `${cfg.programs}.next`;
	// Everything is built while what is installed goes on: a build that fails changes nothing.
	await build(cfg, stage).catch((error) => {
		throw new Stop(say.stopped(error.message));
	});
	// The copy shares its blocks at first; room for the database once more is kept free all the same.
	const size = Number(out("du", ["-sk", path.join(cfg.data, "postgres")]).split("\t")[0]) * 1024;
	if (freeBytes(cfg.data) < size + LOW_DISK) throw new Stop(say.disk(gb(freeBytes(cfg.data)), gb(size + LOW_DISK)));
	await withDatabase(cfg, () => {
		copyNow(cfg);
		// An install of before the door left its person an invitation, and their address nowhere else: the first one.
		if (!cfg.door && sql(cfg, "vera", "select count(*) from account") === "0") {
			const first = "select email from invite where space_id is null order by made_at, id limit 1";
			cfg.ownerEmail ??= sql(cfg, "vera", first) || undefined;
		}
		cfg.door = true;
	});
	await stopAll(cfg);
	remove(before(cfg));
	fs.mkdirSync(before(cfg), { recursive: true });
	write(marker(cfg), JSON.stringify({ copied: false }));
	clone(path.join(cfg.data, "postgres"), path.join(before(cfg), "postgres"));
	clone(path.join(cfg.data, "secrets"), path.join(before(cfg), "secrets"));
	write(marker(cfg), JSON.stringify({ copied: true }));
	const previous = `${cfg.programs}.previous`;
	if (!ours(previous, MADE)) throw new Stop(say.foreign(previous));
	remove(previous);
	ok(LSREGISTER, ["-u", appBundle(cfg, stage)]);
	fs.renameSync(cfg.programs, previous);
	fs.renameSync(stage, cfg.programs);
	try {
		database(cfg);
		writeServices(cfg);
		await startAll(cfg);
	} catch (error) {
		console.error(say.failed(error.message));
		await rollBack(cfg);
		console.error(say.restored);
		process.exitCode = 1;
		return;
	}
	remove(marker(cfg));
	remove(before(cfg));
	ok(LSREGISTER, ["-u", appBundle(cfg, previous)]);
	remove(previous);
	keepConfig(cfg);
	console.log(say.updated);
	if (!cfg.sign) console.log(say.keychain);
}

/** Where what macOS keeps of an app lives, by its identifier. */
const appFolders = (cfg) =>
	[
		`Application Support/${cfg.id}`,
		`Caches/${cfg.id}`,
		`WebKit/${cfg.id}`,
		`HTTPStorages/${cfg.id}`,
		`HTTPStorages/${cfg.id}.binarycookies`,
		`Saved Application State/${cfg.id}.savedState`,
		`Preferences/${cfg.id}.plist`,
		`Logs/${cfg.id}`,
	].map((one) => path.join(HOME, "Library", one));

/** The items this install keeps in the keychain, each under "Vera" with its identifier before its name. */
function keychainItems(cfg) {
	// Without `-d` only what is written beside each item is listed, never what it holds, and nothing is asked.
	const listed = out("security", ["dump-keychain"], { maxBuffer: 1 << 26 });
	return listed.split(/^keychain: /m).flatMap((item) => {
		const account = item.match(/"acct"<blob>="(.*)"$/m)?.[1];
		return item.includes('"svce"<blob>="Vera"') && account?.startsWith(`${cfg.id} `) ? [account] : [];
	});
}

/** Takes the items of this install out of the keychain; those it could not. */
function forgetKeychain(cfg) {
	for (const account of keychainItems(cfg)) ok("security", ["delete-generic-password", "-s", "Vera", "-a", account]);
	return keychainItems(cfg);
}

async function removeAll(cfg, options) {
	// Only where an install wrote what it is: a data folder given by mistake is not deleted.
	if (!exists(path.join(cfg.data, "install.json")) || (!cfg.installed && !exists(cfg.programs)))
		throw new Stop(say.notInstalled);
	let keep = options["keep-conversations"] ? true : options["delete-everything"] ? false : undefined;
	if (keep === undefined) {
		const answer = process.stdin.isTTY ? await ask(say.keep) : "";
		keep = say.yes.test(answer) ? true : /^n(o)?$/i.test(answer) ? false : undefined;
		if (keep === undefined) throw new Stop(say.keepHow);
	}
	let work;
	if (exists(runnerData(cfg)) && exists(runnerProgram(cfg))) {
		const record = path.join(runnerData(cfg), "computer.json");
		work = exists(record) ? JSON.parse(fs.readFileSync(record, "utf8")).work : undefined;
		// With the server up the computer is taken off it too; without, it goes from here all the same.
		await start(cfg)
			.then(() => until("", async () => (await answers(`http://127.0.0.1:${cfg.ports.server}/health`)) === 200, 20))
			.catch(() => {});
		spawnSync(runnerProgram(cfg), ["remove", "--data", runnerData(cfg)], { stdio: "inherit", env: runnerEnv(cfg) });
	}
	await stopAll(cfg);
	remove(agentFile(cfg));
	for (const account of forgetKeychain(cfg)) console.error(`security delete-generic-password -s Vera -a '${account}'`);
	for (const folder of appFolders(cfg)) remove(folder);
	ok("defaults", ["delete", cfg.id]);
	unregister(cfg);
	process.chdir(HOME);
	for (const folder of programFolders(cfg)) {
		if (ours(folder, MADE)) remove(folder);
		else console.error(say.foreign(folder));
	}
	if (keep) {
		for (const what of ["runner", "app", "logs", "before-update", "supervisor", "owner", "invitation.url", MARKER])
			remove(path.join(cfg.data, what));
		keepConfig(cfg, { removed: true });
	} else remove(cfg.data);
	console.log(say.removed);
	if (keep) console.log(say.kept(cfg.data));
	if (work) console.log(say.work(work));
}

async function status(cfg) {
	if (!cfg.installed) throw new Stop(say.notInstalled);
	console.log((await report(cfg, false)).join("\n"));
}

/** What is running, and with `logs` the last lines of each log, clean of what is the person's. */
async function report(cfg, logs) {
	const said = [
		`Vera ${cfg.id}, ${new Date().toISOString()}, macOS ${out("sw_vers", ["-productVersion"])} ${process.arch}`,
	];
	const is = agent(cfg.id);
	said.push(
		`Vera: ${is ? `${is.state}${is.pid ? ` (pid ${is.pid})` : ""}, last exit ${is.exit ?? "-"}` : "not loaded"}`,
	);
	const up = is?.pid ? running(cfg) : {};
	for (const name of SERVICES) said.push(`${name}: ${up[name] ? `running (pid ${up[name]})` : "not running"}`);
	const health = await answers(`http://127.0.0.1:${cfg.ports.server}/health`);
	said.push(`server /health: ${health ?? "no answer"}`);
	// Without it the app cannot let its person in: what keeps it shut is in the server's log.
	if (health) {
		const open = await listens(ownerSocket(cfg));
		said.push(`sign-in with no account: ${open ? "open" : "closed, see logs/server.log"}`);
	}
	if (joined(cfg)) {
		const runner = spawnSync(runnerProgram(cfg), ["status", "--data", runnerData(cfg)], {
			encoding: "utf8",
			env: runnerEnv(cfg),
		});
		said.push(
			...`${runner.stdout}${runner.stderr}`
				.trim()
				.split("\n")
				.map((line) => redacted(line, HOME)),
		);
	} else said.push("runner: this computer is not connected");
	const free = freeBytes(cfg.data);
	said.push(`disk: ${gb(free)} GB free${free < LOW_DISK ? ` — ${say.low}` : ""}`);
	const backups = exists(path.join(cfg.data, "backups"))
		? fs
				.readdirSync(path.join(cfg.data, "backups"))
				.filter((f) => f.endsWith(".dump"))
				.sort()
		: [];
	said.push(`backups: ${backups.length}, last ${backups.at(-1) ?? "none"}; ${say.copiesHold}`);
	if (exists(path.join(control(cfg), "upkeep.json"))) {
		const wrong = JSON.parse(fs.readFileSync(path.join(control(cfg), "upkeep.json"), "utf8"));
		if (wrong.copy_failed) said.push(say.copyFailed);
	}
	if (cfg.developmentSignIn) said.push(say.development);
	if (exists(marker(cfg))) said.push(say.half);
	if (!logs) return said;
	const files = [
		...["vera", "postgres", "server", "accounts", "app"].map((n) => path.join(cfg.data, "logs", `${n}.log`)),
		path.join(runnerData(cfg), "log/runner.log"),
	];
	for (const file of files) {
		if (!exists(file)) continue;
		// The end of a log is what says why: a whole one can be huge.
		const size = fs.statSync(file).size;
		const open = fs.openSync(file, "r");
		const tail = Buffer.alloc(Math.min(size, 256 * 1024));
		fs.readSync(open, tail, 0, tail.length, size - tail.length);
		fs.closeSync(open);
		said.push("", `===== ${path.relative(cfg.data, file)}`, gathered(tail.toString("utf8"), HOME));
	}
	return said;
}

async function logs(cfg, options) {
	if (!cfg.installed) throw new Stop(say.notInstalled);
	const file = path.resolve(
		options.out ??
			path.join(cfg.data, "logs", `report-${new Date().toISOString().slice(0, 16).replaceAll(":", "")}.txt`),
	);
	write(file, `${(await report(cfg, true)).join("\n")}\n`);
	console.log(say.report(file));
	if (!options.out && !options["no-open"]) ok("open", ["-R", file]);
}

/** Copies the database now, as the supervisor does every day. */
const copyNow = (cfg) => run(appProgram(cfg), ["services", "backup", "--data", cfg.data]);

async function backup(cfg) {
	if (!cfg.installed) throw new Stop(say.notInstalled);
	await withDatabase(cfg, () => copyNow(cfg));
	console.log(say.copied(path.join(cfg.data, "backups")));
}

async function restore(cfg, file) {
	if (!cfg.installed) throw new Stop(say.notInstalled);
	const from = path.resolve(file ?? "");
	if (!file || !exists(from)) throw new Stop("restore <backup.dump>");
	await stopAll(cfg);
	// Into a new database, then in place of the old one: a copy that cannot be read changes nothing.
	await withDatabase(cfg, () => {
		sql(cfg, "postgres", "drop database if exists vera_restoring with (force)");
		sql(cfg, "postgres", "create database vera_restoring");
		run(pg(cfg, "pg_restore"), [...pgWhere(cfg), "-d", "vera_restoring", "--exit-on-error", from], {
			env: pgEnv(cfg),
		});
		sql(cfg, "postgres", "drop database vera with (force)");
		sql(cfg, "postgres", "alter database vera_restoring rename to vera");
	}).catch(async (error) => {
		await startAll(cfg);
		throw error;
	});
	await startAll(cfg);
	console.log(say.restoredFrom(from));
}

const HELP = `node scripts/mac/vera.mjs <command>

  install [--email you@example.com] [--yes]   builds and installs everything for you on this Mac; the address is kept
                                              on your person, for the account you may make later
  update                                      builds the sources as they are now; goes back if they do not start
  remove [--keep-conversations | --delete-everything]
  status                                      what runs
  logs [--out file]                           gathers the logs, without words, keys or addresses of people
  backup                                      copies the database now (it is copied every day by itself)
  restore <backup.dump>                       puts the database back from a copy

  --development-sign-in                       for who develops Vera, with install or update: a program of this Mac, as
                                              vera-line, may be sent a sign-in. Updates keep it;
  --no-development-sign-in                    takes it back
  --data, --programs, --id, --port            another place, name and ports (18740 and the two after)
  --sign <hash>|auto                          signs with your Developer ID Application certificate, by its hash, or
                                              with the one that ends last; without it the app is signed ad hoc
`;

async function main() {
	const newer = node();
	if (!newer) {
		console.error(WORDS[language()].need(`Node ${NODE_MAJOR}`, "https://nodejs.org"));
		process.exitCode = 1;
		return;
	}
	if (newer !== process.execPath) {
		const ran = spawnSync(newer, process.argv.slice(1), { stdio: "inherit" });
		process.exitCode = ran.status ?? 1;
		return;
	}
	// What the build runs by name is found, and `pnpm` runs with this Node.
	process.env.PATH = [path.dirname(process.execPath), process.env.PATH, ...PLACES].filter(Boolean).join(path.delimiter);
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			data: { type: "string" },
			programs: { type: "string" },
			id: { type: "string" },
			port: { type: "string" },
			source: { type: "string" },
			email: { type: "string" },
			out: { type: "string" },
			sign: { type: "string" },
			"development-sign-in": { type: "boolean" },
			"no-development-sign-in": { type: "boolean" },
			yes: { type: "boolean" },
			"no-open": { type: "boolean" },
			"keep-conversations": { type: "boolean" },
			"delete-everything": { type: "boolean" },
		},
	});
	const [command, argument] = positionals;
	// What `signed` runs in the session of the screen.
	if (command === "codesign") return codesign(argument, values.sign, values.id);
	const cfg = config(values);
	say = WORDS[cfg.lang];
	const commands = {
		install: () => install(cfg, values),
		update: () => update(cfg),
		remove: () => removeAll(cfg, values),
		status: () => status(cfg),
		logs: () => logs(cfg, values),
		backup: () => backup(cfg),
		restore: () => restore(cfg, argument),
	};
	if (!commands[command]) return console.log(HELP);
	// The installed copy builds with the installer of the sources, which knows what they are, and ends as it does.
	const sources = path.join(cfg.source, "scripts/mac/vera.mjs");
	if (
		(command === "update" || command === "install") &&
		fileURLToPath(import.meta.url) !== sources &&
		exists(sources)
	) {
		const ran = spawnSync(process.execPath, [sources, ...process.argv.slice(2)], { stdio: "inherit" });
		process.exitCode = ran.status ?? 1;
		return;
	}
	try {
		await commands[command]();
	} catch (error) {
		if (!(error instanceof Stop)) throw error;
		console.error(error.message);
		process.exitCode = 1;
	}
}

await main();

// Runs a command with a Postgres of its own, in Docker, unless VERA_TEST_DATABASE already names one.
import { execFileSync, spawnSync } from "node:child_process";

const [command, ...rest] = process.argv.slice(2);
const run = (env) => spawnSync(command, rest, { stdio: "inherit", env: { ...process.env, ...env } }).status ?? 1;
if (process.env.VERA_TEST_DATABASE) process.exit(run({}));

const docker = (...words) =>
	execFileSync("docker", words, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const id = docker("run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=test", "-p", "127.0.0.1::5432", "postgres:18-alpine");
const end = () => spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		end();
		process.exit(130);
	});
}
let status = 1;
try {
	const port = docker("port", id, "5432").split("\n")[0].split(":").at(-1);
	// The image starts Postgres twice: only the second one listens on the network.
	const ready = () =>
		spawnSync("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], { stdio: "ignore" }).status ===
		0;
	for (let i = 0; !ready(); i++) {
		if (i === 60) throw new Error("Postgres did not start in 30 seconds");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
	}
	status = run({ VERA_TEST_DATABASE: `postgres://postgres:test@127.0.0.1:${port}/postgres` });
} finally {
	end();
}
process.exit(status);

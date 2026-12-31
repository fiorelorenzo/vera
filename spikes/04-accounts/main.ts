/** Runs the server on a real Postgres and walks through it with a real Chrome. `bun main.ts` */
import { $, SQL } from "bun";
import { join } from "node:path";
import { Browser, type Reply } from "./browser";
import { provider } from "./provider";

const here = import.meta.dir;
await $`cargo build --quiet`.cwd(here);
const box = `vera-next-accounts-${process.pid}`;
await $`docker run -d --rm --name ${box} -e POSTGRES_PASSWORD=trial -p 127.0.0.1:0:5432 postgres:18-alpine`.quiet();
let chrome: Browser | undefined;
const outside = provider();
let server: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
const is = (r: Reply, status: number, what: string) => {
	need(r.status === status, `${what}: ${r.status} ${JSON.stringify(r.body)} instead of ${status}`);
	return r.body;
};
const done: string[] = [];
const step = (name: string) => void (done.push(name), console.log(`ok   ${name}`));

try {
	chrome = await Browser.open();
	const port = (await $`docker port ${box} 5432`.text()).trim().split(":").at(-1);
	const root = new SQL(`postgres://postgres:trial@127.0.0.1:${port}/postgres`);
	for (let i = 0; ; i++) {
		// The image starts once to prepare itself and then again: only the second one listens on the network.
		if (await root`select 1`.then(() => true, () => false)) break;
		need(i < 150, "Postgres did not start");
		await Bun.sleep(200);
	}
	await root.file(join(here, "schema.sql"));
	const env = { ...process.env, DATABASE: `127.0.0.1:${port}/postgres`, ISSUER: outside.server.url.origin, FIRST: "luca@example.com" };
	server = Bun.spawn([join(here, "target/debug/accounts")], { env, stdout: "pipe", stderr: "inherit" });
	let text = "";
	const reader = server.stdout.getReader();
	while (!/READY .*\n/.test(text)) {
		const { value, done } = await reader.read();
		need(!done, "the server did not start");
		text += new TextDecoder().decode(value);
	}
	void (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			text += new TextDecoder().decode(value);
		}
	})();
	const origin = /READY (.*)/.exec(text)![1];
	const first = /INVITE (.*)/.exec(text)![1];
	const [luca, sara, paolo] = [await chrome.person(origin), await chrome.person(origin), await chrome.person(origin)];

	// Luca opens the first account, leaves and comes back with the passkey alone.
	is(await luca.call("GET", "/spaces"), 401, "spaces without signing in");
	is(await luca.newPasskey({ invite: first, name: "Luca" }), 200, "first passkey");
	const session = (await luca.cookies()).find(c => c.name === "__Host-session");
	need(session?.httpOnly && session.secure && session.sameSite === "Lax", `cookie: ${JSON.stringify(session)}`);
	const [personal] = is(await luca.call("GET", "/spaces"), 200, "spaces");
	need(personal.kind === "personal" && personal.role === "owner", "no personal space");
	await luca.forget();
	is(await luca.call("GET", "/spaces"), 401, "spaces after leaving");
	is(await luca.enter(), 200, "entering with the passkey");
	need(is(await luca.call("GET", "/spaces"), 200, "spaces")[0].id === personal.id, "another account");
	step("an invite opens an account with a passkey, and the passkey alone opens it again");

	is(await luca.run(`const r = await fetch("/passkey/enter/done", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(window.answer) }); return { status: r.status, body: await r.json() };`), 400, "the same answer twice");
	is(await sara.newPasskey({ invite: first, name: "Sara" }), 410, "an invite used twice");
	step("an answer or an invite works once");

	// Two teams. Sara is a member of the first, Paolo a guest of it. The second is only Luca's.
	const studio = is(await luca.call("POST", "/spaces", { name: "Studio Nord" }), 200, "team").id;
	const other = is(await luca.call("POST", "/spaces", { name: "Alveare" }), 200, "other team").id;
	/** The link is read from the mail, the way the invited person gets it. */
	const invite = async (email: string, role: string, space = studio) => {
		const from = text.length;
		const answer = is(await luca.call("POST", `/spaces/${space}/invites`, { email, role }), 200, "invite");
		const mail = () => new RegExp(`MAIL ${email} (\\S+)\n`).exec(text.slice(from))?.[1];
		for (let i = 0; i < 50 && !mail(); i++) await Bun.sleep(20);
		const token = mail();
		need(token && !JSON.stringify(answer).includes(token), "whoever invites sees the link meant for somebody else");
		return token!;
	};
	const forSara = await invite("sara@example.com", "member");
	const seen = is(await sara.call("GET", `/invites/${forSara}`), 200, "looking at the invite");
	need(seen.space === "Studio Nord" && seen.by === "Luca" && seen.email === "sara@example.com", JSON.stringify(seen));
	const saraId = is(await sara.newPasskey({ invite: forSara, name: "Sara" }), 200, "Sara").account;
	need(await sara.newPasskey().then(() => false, e => /already registered/.test(e.message)), "the same key registered twice");
	need(is(await sara.call("GET", "/spaces"), 200, "spaces").map((s: any) => s.role).toString() === "owner,member", "Sara's spaces");
	step("an invited person joins the team with the role chosen for them");

	// Paolo comes in with an outside account.
	const paoloOutside = { sub: "p1", email: "paolo@example.com", name: "Paolo", verified: true };
	outside.state.as = { ...paoloOutside, verified: false };
	need((await paolo.visit("/outside/start")).text.includes("did not verify"), "an address nobody checked was accepted");
	outside.state.as = { ...paoloOutside, sub: "x9", email: "LUCA@example.com" };
	need((await paolo.visit("/outside/start")).text.includes("already has an account"), "an outside account took over Luca's");
	outside.state.as = paoloOutside;
	outside.state.nonce = "somebody else's";
	need((await paolo.visit("/outside/start")).text.includes("did not confirm"), "a token made for another sign-in was accepted");
	outside.state.nonce = null;
	need((await paolo.visit("/outside/back?code=x&state=y")).text.includes("start again"), "a return without a start was accepted");
	const forPaolo = await invite("paolo@example.com", "guest");
	need((await paolo.visit(`/outside/start?invite=${forPaolo}`)).path === "/", "Paolo did not come in");
	need(is(await paolo.call("GET", "/spaces"), 200, "spaces").length === 2, "Paolo's spaces");
	is(await paolo.newPasskey(), 200, "a passkey for somebody already in");
	await paolo.forget();
	is(await paolo.enter(), 200, "Paolo with the passkey");
	outside.state.as = { sub: "l1", email: "luca.altro@example.com", name: "Luca", verified: true };
	const { go } = is(await luca.call("POST", "/outside/add"), 200, "adding an outside account");
	need((await luca.visit(go)).path === "/", "Luca did not add the outside account");
	await luca.forget();
	await luca.visit("/outside/start");
	need(is(await luca.call("GET", "/spaces"), 200, "spaces").some((s: any) => s.id === personal.id), "the outside account opened another account");
	outside.state.as = { sub: "evil", email: "evil@example.net", name: "Evil", verified: true };
	await sara.visit("/outside/start");
	need(is(await sara.call("GET", "/spaces"), 200, "spaces").length === 1, "a link added somebody's outside account to Sara's");
	is(await sara.enter(), 200, "Sara again");
	step("an outside account opens or joins an account, never takes one over");

	const wrong = await invite("giulia@example.com", "admin");
	is(await sara.call("POST", `/invites/${wrong}`), 403, "an invite for somebody else");
	is(await sara.call("GET", `/invites/${wrong}`), 200, "the invite is still valid");
	is(await sara.call("POST", `/spaces/${studio}/invites`, { email: "x@example.com", role: "admin" }), 403, "a member who invites");
	is(await luca.call("POST", `/spaces/${crypto.randomUUID()}/invites`, { email: "x@example.com", role: "admin" }), 403, "an invite to a space that is not there");
	is(await luca.call("POST", `/spaces/${personal.id}/invites`, { email: "x@example.com", role: "admin" }), 403, "an invite to a personal space");
	const race = await invite("sara@example.com", "member", other);
	const both = await Promise.all([1, 2, 3, 4].map(() => sara.call("POST", `/invites/${race}`)));
	need(both.filter(r => r.status === 200).length === 1, `an invite accepted ${both.map(r => r.status)}`);
	is(await luca.call("DELETE", `/spaces/${other}/members/${saraId}`), 200, "removing Sara from the other team");
	step("only who may invite does, and an invite is only for its address");

	// What is written stays in its space, also when the query forgets to say which.
	is(await luca.call("POST", `/spaces/${studio}/notes`, { text: "studio" }), 200, "note");
	is(await luca.call("POST", `/spaces/${studio}/notes`, { text: "studio, opened", opened: true }), 200, "opened note");
	is(await luca.call("POST", `/spaces/${other}/notes`, { text: "alveare" }), 200, "other note");
	is(await luca.call("POST", `/spaces/${personal.id}/notes`, { text: "mine" }), 200, "personal note");
	const all = async (who: typeof luca) => is(await who.call("GET", `/spaces/${studio}/notes`), 200, "notes").all.join(" | ");
	need((await all(luca)) === "alveare | mine | studio | studio, opened", await all(luca));
	need((await all(sara)) === "studio | studio, opened", await all(sara));
	need((await all(paolo)) === "studio, opened", await all(paolo));
	is(await paolo.call("POST", `/spaces/${studio}/notes`, { text: "x" }), 403, "a guest who writes");
	is(await sara.call("POST", `/spaces/${other}/notes`, { text: "x" }), 403, "a note in another team");
	const as = (user: string) => new SQL(`postgres://${user}:${user}@127.0.0.1:${port}/postgres`, { max: 1 });
	const [app, gate] = [as("app"), as("gate")];
	need((await app`select count(*)::int as n from note`)[0].n === 0, "without an account the database shows notes");
	for (const query of [() => app`select * from session`, () => app`select * from passkey`, () => app`update membership set role = 'owner'`, () => gate`select * from note`]) need(await query().then(() => false, e => /permission denied/.test(e.message)), "a role reads what is not its own");
	// Many people through few connections: nobody inherits the account of the one before.
	const mixed = await Promise.all(Array.from({ length: 150 }, (_, i) => all([luca, sara, paolo][i % 3])));
	need(new Set(mixed.map((m, i) => `${i % 3} ${m}`)).size === 3, "answers mixed between people");
	await Promise.all([app.close(), gate.close()]);
	step("two teams and a personal space stay apart, by the database's own rules");

	// A computer.
	const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	const post = async (path: string, body: object, headers: Record<string, string> = {}): Promise<Reply> => {
		const r = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
		return { status: r.status, body: await r.json() };
	};
	const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
	const { device, code } = is(await post("/device/start", { name: "Portatile", key }), 200, "device");
	const sign = async (at = Date.now(), pair = keys) => ({ device, at, signature: Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, Buffer.from(`vera-next device\n${device}\n${at}`))).toString("base64url") });
	is(await post("/device/token", await sign()), 401, "a computer nobody approved");
	is(await sara.call("POST", "/device/approve", { code: "AAAAAAAA" }), 410, "a wrong code");
	need(is(await sara.call("POST", "/device/approve", { code }), 200, "approval").name === "Portatile", "another computer");
	is(await luca.call("POST", "/device/approve", { code }), 410, "a code used twice");
	const signed = await sign();
	const bearer = { authorization: `Bearer ${is(await post("/device/token", signed), 200, "token").token}` };
	is(await post("/device/token", signed), 401, "a signature used twice");
	is(await post("/device/token", await sign(Date.now(), (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair)), 401, "another key");
	is(await post("/device/token", await sign(Date.now() + 120_000)), 401, "a signature from the future");
	const get = (path: string) => fetch(origin + path, { headers: bearer });
	need((await get("/spaces")).status === 200 && (await get("/sessions")).status === 403, "what a computer may do");
	need((await fetch(`${origin}/spaces`, { headers: { cookie: `__Host-session=${bearer.authorization.slice(7)}` } })).status === 401, "a computer's token used as a person's");
	is(await post(`/spaces/${studio}/invites`, { email: "x@example.com", role: "guest" }, bearer), 403, "a computer that invites");
	is(await sara.call("DELETE", `/devices/${device}`), 200, "removing the computer");
	need((await get("/spaces")).status === 401, "a removed computer still enters");
	step("a computer joins with a code, proves itself with its key and is cut off at once");

	// Leaving.
	const list = is(await luca.call("GET", "/sessions"), 200, "sessions");
	need(list.length >= 2 && list.filter((s: any) => s.this).length === 1, JSON.stringify(list));
	is(await sara.call("DELETE", `/sessions/${list.find((s: any) => s.this).id}`), 200, "ending somebody else's session");
	is(await luca.call("GET", "/sessions"), 200, "Luca is still in");
	is(await luca.call("DELETE", `/spaces/${studio}/members/${saraId}`), 200, "removing Sara");
	need((await all(sara)) === "" && is(await sara.call("GET", "/spaces"), 200, "spaces").length === 1, "Sara still sees the team");
	is(await sara.call("DELETE", `/spaces/${studio}/members/${saraId}`), 403, "removing twice");
	need((await fetch(`${origin}/spaces`, { method: "POST", headers: { cookie: `__Host-session=${(await luca.cookies()).find(c => c.name === "__Host-session").value}`, origin: "https://elsewhere.example", "content-type": "application/json" }, body: `{"name":"x"}` })).status === 403, "another site acts for Luca");
	step("a removed person sees nothing more, and another site cannot act for somebody");

	const stat = await Bun.file(`/proc/${server.pid}/status`).text();
	console.log(`\nserver memory after the walk: ${Math.round(Number(/VmRSS:\s+(\d+)/.exec(stat)![1]) / 1024)} MB (debug build)`);
	await root.close();
} catch (e) {
	console.log(`FAIL after "${done.at(-1) ?? "nothing"}": ${(e as Error).stack}`);
	process.exitCode = 1;
} finally {
	server?.kill();
	chrome?.close();
	outside.server.stop(true);
	await $`docker rm -f ${box}`.quiet().nothrow();
}
process.exit();

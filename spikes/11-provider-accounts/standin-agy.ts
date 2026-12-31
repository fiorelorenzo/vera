#!/usr/bin/env bun
/** Stands in for Google's Antigravity program, which omp runs to sign in: an address, then a code on stdin. */
import { mkdirSync, writeFileSync } from "node:fs";
import { accessToken, refreshToken } from "./standin";

const dir = `${process.argv[process.argv.indexOf("--gemini-dir") + 1]}/antigravity-cli`;
const client = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
console.log(`Open https://accounts.google.com/o/oauth2/auth?client_id=${client} and paste the code.`);
for await (const code of console) {
	const account = code.trim().split("-").at(-1)!;
	mkdirSync(dir, { recursive: true });
	const token = { access_token: accessToken(account, 3600), refresh_token: refreshToken(account), expiry: new Date(Date.now() + 3600_000).toISOString() };
	writeFileSync(`${dir}/antigravity-oauth-token`, JSON.stringify({ auth_method: "consumer", id_token_email: `${account}@example.com`, token }));
	break;
}
process.exit(0);

/** A stand-in for Google or Microsoft: it says yes for whoever `as` names. */
const enc = (data: unknown) => Buffer.from(typeof data === "string" ? data : JSON.stringify(data)).toString("base64url");
const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const key = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "one", use: "sig", alg: "RS256" };
export type Persona = { sub: string; email: string; name: string; verified: boolean };

export function provider() {
	const codes = new Map<string, { nonce: string; challenge: string; who: Persona }>();
	const state = { as: null as Persona | null, nonce: null as string | null };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const issuer = url.origin;
			if (url.pathname === "/.well-known/openid-configuration")
				return Response.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/keys`,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
				});
			if (url.pathname === "/keys") return Response.json({ keys: [key] });
			if (url.pathname === "/authorize") {
				const q = (name: string) => url.searchParams.get(name)!;
				const code = crypto.randomUUID();
				codes.set(code, { nonce: q("nonce"), challenge: q("code_challenge"), who: state.as! });
				return Response.redirect(`${q("redirect_uri")}?code=${code}&state=${q("state")}`);
			}
			const form = new URLSearchParams(await request.text());
			const known = codes.get(form.get("code")!);
			codes.delete(form.get("code")!);
			const challenge = new Bun.CryptoHasher("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
			if (!known || challenge !== known.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
			const now = Math.floor(Date.now() / 1000);
			const { sub, email, name, verified } = known.who;
			const claims = { iss: issuer, aud: "vera-next", sub, email, name, email_verified: verified, nonce: state.nonce ?? known.nonce, iat: now, exp: now + 300 };
			const body = `${enc({ alg: "RS256", kid: "one" })}.${enc(claims)}`;
			const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(body))).toString("base64url");
			return Response.json({ access_token: "x", token_type: "bearer", expires_in: 300, id_token: `${body}.${signature}` });
		},
	});
	return { state, server };
}

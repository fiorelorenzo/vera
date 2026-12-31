import { createHash } from "node:crypto";

/** `bytes` when they are the package the npm registry describes by `integrity`, or an error. */
export function checked(bytes, integrity) {
	if (integrity !== `sha512-${createHash("sha512").update(bytes).digest("base64")}`)
		throw new Error("the download does not match the integrity the registry gives");
	return bytes;
}

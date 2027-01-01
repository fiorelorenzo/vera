// What of a log may leave the computer: no words people wrote, no key, no address of a person, no name in a path.

/** Lines our programs write: a time first, or what a program says when it ends in an error. */
const OURS = /^(\d{4}-\d\d-\d\d[T ]|Error:|error:|thread '.*' panicked|.*panicked at )/;

/** One line, with everything that could name a person or open a door taken out. */
export function redacted(line, home) {
	const clean = line
		.replace(/^(Name|Nome): .*/, "$1: <name>")
		.replaceAll(home, "~")
		.replace(/\/Users\/[^/\s"']+/g, "/Users/<user>")
		.replace(/[\w.+%-]+@[\w-]+(\.[\w-]+)+/g, "<email>")
		.replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']*/g, "$1?<hidden>")
		.replace(/\/(invite|signin)\/[^\s"'/]+/g, "/$1/<hidden>")
		.replace(/postgres(ql)?:\/\/[^\s"'@]*@/g, "postgres://<hidden>@")
		.replace(/\b(Bearer\s+\S+|sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, "<key>")
		// Long runs of letters and digits are keys or tokens, but not ids of ours, which help to follow a fault.
		.replace(/(?<![\w-])[A-Za-z0-9_+=-]{28,}(?![\w-])/g, (run) =>
			/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run) ? run : "<key>",
		)
		// What is quoted in an error is what somebody wrote or is called.
		.replace(/"(?:[^"\\]|\\.)*"/g, '"…"')
		.replace(/(?<![a-z])'(?:[^'\\]|\\.)*'/g, "'…'");
	return clean.length > 400 ? `${clean.slice(0, 400)} …` : clean;
}

/** The last `most` lines of a log that are ours, and how many others were left out. */
export function gathered(text, home, most = 300) {
	const lines = text.split("\n").filter((line) => line.trim());
	const ours = lines.filter((line) => OURS.test(line));
	const left = lines.length - ours.length;
	const kept = ours.slice(-most).map((line) => redacted(line, home));
	if (left > 0) kept.push(`(${left} lines that are not of Vera's programs are left out)`);
	return kept.join("\n");
}

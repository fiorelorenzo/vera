/** Removes every packet, every key, every folder and every browser of the trial, and says that nothing is left. */
import { existsSync, rmSync } from "node:fs";
import { docker } from "./box";
import { Vault } from "./vault";

/** Returns what is still there. The list of sites stays: it holds no access. */
export function removeAll(vault: Vault) {
	vault.removed();
	const browsers = () => docker("ps", "-aq", "--filter", `name=${vault.containers}`).split("\n").filter(Boolean);
	if (browsers().length) docker("rm", "-f", ...browsers());
	const places = [vault.ram, vault.home, vault.keys];
	for (const path of places) rmSync(path, { recursive: true, force: true });
	return [...places.filter(p => existsSync(p)), ...browsers().map(b => `container ${b}`)];
}

if (import.meta.main) {
	const vault = new Vault();
	// The page, if it runs, is stopped first, or it could seal again what is being removed.
	const pid = vault.page();
	if (pid) process.kill(pid, "SIGTERM");
	for (let i = 0; i < 100 && vault.page(); i++) await Bun.sleep(100);
	const left = [...(vault.page() ? [`the page, process ${pid}`] : []), ...removeAll(vault)];
	if (left.length) console.log(`Still there: ${left.join(", ")}`);
	else console.log("Nothing is left: no packet, no key, no folder, no browser. Sign out on each site too, from its own settings.");
	process.exit(left.length ? 1 : 0);
}

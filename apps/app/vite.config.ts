import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const WRITTEN = fileURLToPath(new URL("./src/generated/notices.txt", import.meta.url));

/** The third-party notices the app owes, as `virtual:notices`: written before a build that is given to people, and
 * empty in one that never is. */
export const notices = (text = existsSync(WRITTEN) ? readFileSync(WRITTEN, "utf8") : ""): Plugin => ({
	name: "notices",
	resolveId: (id) => (id === "virtual:notices" ? "\0notices" : undefined),
	load: (id) => (id === "\0notices" ? `export default ${JSON.stringify(text)}` : undefined),
});

export default defineConfig({
	plugins: [react(), notices()],
	clearScreen: false,
	// Tauri looks for the page at this address, so another port would show an empty window.
	server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
	// The oldest system view the app runs in.
	build: { target: "safari16" },
});

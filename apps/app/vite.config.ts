import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	clearScreen: false,
	// Tauri looks for the page at this address, so another port would show an empty window.
	server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
	// The oldest system view the app runs in.
	build: { target: "safari16" },
});

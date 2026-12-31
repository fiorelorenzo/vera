/** Between a browser and the person who looks at it. The page leaves as pictures and nothing else; what the person does comes back as gestures. */
import { join } from "node:path";
import { Cdp } from "../07-agent-browser/chrome";

type Sent = { type: string; [k: string]: any };
export const count = { bytes: 0, pictures: 0 };

/** What in the page needs something of ours: a field needs the keyboard, a list of the system is drawn by the app. */
const FIELDS = `(() => [...document.querySelectorAll("input,textarea,select,[contenteditable]")].map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, kind: e.tagName === "SELECT" ? "list" : /^(checkbox|radio|button|submit|file|range|color)$/.test(e.type) ? "" : e.type === "password" ? "password" : "text" } }).filter(r => r.kind && r.w && r.y < innerHeight && r.y + r.h > 0))()`;

export async function relay(socket: string, size = { width: 390, height: 700 }) {
	const cdp = await Cdp.open(socket);
	const { targetInfos } = await cdp.send("Target.getTargets");
	const target = targetInfos.find((t: any) => t.type === "page").targetId;
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target, flatten: true });
	const page = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
	const watching = new Set<Bun.ServerWebSocket<unknown>>();
	const tell = (m: Sent) => { for (const w of watching) w.send(JSON.stringify(m)); };
	let files = 0, dialog = false;
	await Promise.all([page("Page.enable"), page("DOM.enable"), page("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: true }), page("Emulation.setTouchEmulationEnabled", { enabled: true }), page("Page.setInterceptFileChooserDialog", { enabled: true })]);
	const fields = async () => {
		if (dialog) return;
		const { result } = await page("Runtime.evaluate", { expression: FIELDS, returnByValue: true }).catch(() => ({ result: {} }));
		if (result.value) tell({ type: "fields", fields: result.value });
	};
	let last = 0, soon: Timer | undefined;
	cdp.on = (method, p) => {
		if (method === "Page.screencastFrame") {
			const data = Buffer.from(p.data, "base64");
			const head = Buffer.alloc(4);
			head.writeUInt32BE(p.sessionId);
			// The next picture leaves only when this one has arrived, so a slow network gets fewer and never late ones.
			for (const w of watching) w.send(Buffer.concat([head, data]));
			count.bytes += data.length + 4;
			count.pictures++;
			clearTimeout(soon);
			if (Date.now() - last > 250) (last = Date.now()), void fields();
			else soon = setTimeout(fields, 120);
		}
		if (method === "Page.javascriptDialogOpening") (dialog = true), tell({ type: "question", text: p.message, kind: p.type });
		if (method === "Page.fileChooserOpened") (files = p.backendNodeId), tell({ type: "file" });
	};
	const start = () => page("Page.startScreencast", { format: "jpeg", quality: 55, maxWidth: size.width * 2, maxHeight: size.height * 2 });
	const does: Record<string, (m: any) => unknown> = {
		got: m => page("Page.screencastFrameAck", { sessionId: m.n }),
		tap: async m => {
			const point = [{ x: m.x, y: m.y }];
			void page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point });
			void page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		},
		touch: m => page("Input.dispatchTouchEvent", { type: m.phase, touchPoints: m.phase === "touchEnd" ? [] : [{ x: m.x, y: m.y }] }),
		write: m => page("Input.insertText", { text: m.text }),
		/** While an accent or a word is being composed, the page shows it as a phone would. */
		compose: m => page("Input.imeSetComposition", { text: m.text, selectionStart: m.text.length, selectionEnd: m.text.length }),
		key: m => {
			const code = { Enter: 13, Backspace: 8 }[m.key as "Enter"];
			void page("Input.dispatchKeyEvent", { type: "keyDown", key: m.key, code: m.key, windowsVirtualKeyCode: code, ...(m.key === "Enter" && { text: "\r" }) });
			void page("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.key, windowsVirtualKeyCode: code });
		},
		list: async m => {
			const { result } = await page("Runtime.evaluate", { expression: `(() => { const e = document.elementFromPoint(${Number(m.x)}, ${Number(m.y)}); if (e?.tagName !== "SELECT") return null; globalThis.__list = e; return { at: e.selectedIndex, options: [...e.options].map(o => o.text) } })()`, returnByValue: true });
			if (result.value) tell({ type: "list", ...result.value });
		},
		chosen: m => page("Runtime.evaluate", { expression: `(() => { const e = globalThis.__list; e.selectedIndex = ${Number(m.at)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })) })()` }),
		answer: m => ((dialog = false), page("Page.handleJavaScriptDialog", { accept: !!m.yes })),
		file: async m => page("DOM.setFileInputFiles", { files: [m.path], backendNodeId: files }),
		open: m => page("Page.navigate", { url: m.url }),
	};
	const app = Bun.file(join(import.meta.dir, "phone.html"));
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (r, s) => (new URL(r.url).pathname === "/screen" ? (s.upgrade(r) ? undefined : new Response("no", { status: 400 })) : new Response(app, { headers: { "content-type": "text/html" } })),
		websocket: {
			async open(w) {
				watching.add(w);
				await page("Page.stopScreencast");
				await start();
				await fields();
			},
			message(w, raw) {
				const m = JSON.parse(String(raw));
				if (m.type === "ping") return void w.send(JSON.stringify({ type: "pong", at: m.at }));
				Promise.resolve(does[m.type]?.(m)).catch(() => {});
			},
			close(w) {
				watching.delete(w);
				if (!watching.size) void page("Page.stopScreencast").catch(() => {});
			},
		},
	});
	return { port: server.port!, page, stop: () => (server.stop(true), cdp.ws.close()) };
}

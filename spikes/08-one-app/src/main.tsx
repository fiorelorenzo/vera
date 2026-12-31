import { useVirtualizer } from "@tanstack/react-virtual";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Message = { n: number; who: "person" | "agent"; text: string };
const frame = () => new Promise<number>(done => requestAnimationFrame(done));
/** What the eye notices: how long each picture stayed, while `each` moves something. */
async function watch(seconds: number, each: (n: number) => void) {
	const times: number[] = [];
	const end = performance.now() + seconds * 1000;
	let was = await frame();
	for (let n = 0; performance.now() < end; n++) {
		each(n);
		const now = await frame();
		times.push(now - was);
		was = now;
	}
	const sorted = times.toSorted((a, b) => a - b);
	return { pictures: Math.round((1000 * times.length) / times.reduce((a, b) => a + b, 0)), p95: Math.round(sorted[Math.floor(sorted.length * 0.95)]), worst: Math.round(sorted.at(-1)!), over50: times.filter(t => t > 50).length };
}

const diff = Array.from({ length: 5000 }, (_, i) => (i % 9 === 3 ? `-	const price = order.total * ${i};` : i % 9 === 4 ? `+	const price = round(order.total * ${i}, 2);` : ` 	// line ${i} of the file, left as it was`));

function List<T>({ items, children, className, box, size }: { items: T[]; children(item: T): React.ReactNode; className(item: T): string; box: React.RefObject<HTMLDivElement | null>; size: number }) {
	const rows = useVirtualizer({ count: items.length, getScrollElement: () => box.current, estimateSize: () => size, overscan: 8 });
	return (
		<div className="pane" ref={box}>
			<div style={{ height: rows.getTotalSize(), position: "relative" }}>
				{rows.getVirtualItems().map(row => (
					<div key={row.key} data-index={row.index} ref={rows.measureElement} className={className(items[row.index])} style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${row.start}px)` }}>
						{children(items[row.index])}
					</div>
				))}
			</div>
		</div>
	);
}

function Shell({ ready }: { ready(t: Terminal): void }) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const t = new Terminal({ fontSize: 13, scrollback: 5000, cols: Math.max(30, Math.floor((innerWidth - 60) / 8)), rows: 24 });
		t.open(box.current!);
		ready(t);
		return () => t.dispose();
	}, [ready]);
	return <div className="pane terminal" ref={box} />;
}

function App({ first }: { first: Message[] }) {
	const [pane, setPane] = useState<"talk" | "diff" | "shell">("talk");
	const [messages, setMessages] = useState(first);
	const box = useRef<HTMLDivElement>(null);
	const terminal = useRef<((t: Terminal) => void) | null>(null);
	const ready = useRef((t: Terminal) => terminal.current?.(t)).current;
	const down = () => box.current && (box.current.scrollTop = box.current.scrollHeight);
	useLayoutEffect(() => {
		down();
		// With the keyboard open an iPhone leaves the page as tall as before and pushes it up: it is made shorter and put back.
		const view = visualViewport!;
		const fit = () => {
			const covered = innerHeight - view.height > 120;
			document.documentElement.style.setProperty("--tall", `${view.height}px`);
			document.documentElement.classList.toggle("typing", covered || innerHeight < screen.height * 0.75);
			scrollTo(0, 0);
			down();
		};
		view.addEventListener("resize", fit);
		view.addEventListener("scroll", fit);
		return () => (view.removeEventListener("resize", fit), view.removeEventListener("scroll", fit));
	}, []);
	useEffect(() => {
		(async () => {
			await frame();
			await frame();
			const report: Record<string, unknown> = { opened: await invoke("painted") };
			if (!(await invoke<boolean>("measuring"))) return void invoke("report", { report });
			await new Promise(done => setTimeout(done, 1500));
			const began = performance.now();
			const all = await invoke<Message[]>("conversation", { last: 10000 });
			setMessages(all);
			await frame();
			await frame();
			report.tenThousand = Math.round(performance.now() - began);
			down();
			report.still = await watch(2, () => {});
			report.scroll = await watch(5, () => box.current && (box.current.scrollTop -= 60));
			// An answer that arrives a few letters at a time, 60 times a second, from the Rust side.
			down();
			const channel = new Channel<string>();
			channel.onmessage = piece => {
				setMessages(m => [...m.slice(0, -1), { ...m.at(-1)!, text: m.at(-1)!.text + piece }]);
				requestAnimationFrame(down);
			};
			setMessages(m => [...m, { n: m.length, who: "agent", text: "" }]);
			void invoke("answer", { channel });
			report.answer = await watch(5, () => {});
			setPane("diff");
			await frame();
			await frame();
			report.diff = await watch(5, () => box.current && (box.current.scrollTop += 60));
			const shell = new Promise<Terminal>(done => (terminal.current = done));
			setPane("shell");
			const t = await shell;
			report.shell = await watch(5, n => t.write(Array.from({ length: 40 }, (_, i) => `\x1b[3${i % 8}mline ${n * 40 + i}\x1b[0m built in ${(i * 7) % 90} ms, nothing to report\r\n`).join("")));
			setPane("talk");
			await new Promise(done => setTimeout(done, 300));
			report.webview = navigator.userAgent;
			await invoke("report", { report });
			await frame().then(down);
		})();
	}, []);
	return (
		<div className="app">
			<nav>
				{(["talk", "diff", "shell"] as const).map(p => (
					<button key={p} aria-current={pane === p} onClick={() => setPane(p)}>
						{{ talk: "Conversation", diff: "Changes", shell: "Terminal" }[p]}
					</button>
				))}
			</nav>
			{pane === "talk" && <List key="talk" items={messages} box={box} size={90} className={m => `message ${m.who}`}>{m => <p>{m.text}</p>}</List>}
			{pane === "diff" && <List key="diff" items={diff} box={box} size={20} className={l => `line ${l[0] === "+" ? "plus" : l[0] === "-" ? "minus" : ""}`}>{l => l}</List>}
			{pane === "shell" && <Shell ready={ready} />}
			<form
				onSubmit={e => {
					e.preventDefault();
					const field = e.currentTarget.elements[0] as HTMLInputElement;
					if (!field.value) return;
					setMessages(m => [...m, { n: m.length, who: "person", text: field.value }]);
					field.value = "";
					requestAnimationFrame(() => requestAnimationFrame(down));
				}}
			>
				<input aria-label="Message" placeholder="Write to Ada" enterKeyHint="send" />
			</form>
		</div>
	);
}

const first = await invoke<Message[]>("conversation", { last: 60 });
createRoot(document.getElementById("root")!).render(<App first={first} />);

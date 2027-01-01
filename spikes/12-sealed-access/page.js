// Runs inside each frame, in a world of its own that the site cannot see or change.
(base => {
	if (globalThis.agent) return;
	const ids = new WeakMap(), byId = new Map();
	let now = new Map(), shown = new Map();
	let last = base, changed = performance.now();
	new MutationObserver(() => (changed = performance.now())).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
	const says = e => clean(/^(BUTTON|A|TD|LI|DIV|SPAN|SUMMARY)$/.test(e.tagName) ? e.innerText : "").slice(0, 90);
	const id = e => {
		if (!ids.has(e)) ids.set(e, ++last), byId.set(last, new WeakRef(e));
		now.set(ids.get(e), says(e));
		return ids.get(e);
	};
	const clean = s => (s ?? "").replace(/\s+/g, " ").trim();
	const visible = e => e.checkVisibility({ visibilityProperty: true });
	const roles = { button: "button", link: "link", checkbox: "box", radio: "choice", switch: "switch", tab: "tab", menuitem: "item", option: "option", combobox: "list", textbox: "field", searchbox: "field", gridcell: "cell" };
	const inside = e => (e.shadowRoot ? [...e.shadowRoot.childNodes] : e.tagName === "SLOT" && e.assignedNodes().length ? e.assignedNodes() : [...e.childNodes]);
	/** Nothing says it can be used, but the pointer becomes a hand, and here and not around it. */
	const hand = e => getComputedStyle(e).cursor === "pointer" && (!e.parentElement || getComputedStyle(e.parentElement).cursor !== "pointer") && !e.querySelector("a[href],button,input,select,textarea,[role]") && clean(e.innerText).length < 90;
	function told(e) {
		const tag = e.tagName, role = e.getAttribute("role"), off = e.disabled || e.getAttribute("aria-disabled") === "true" ? " off" : "";
		if (tag === "INPUT") {
			if (e.type === "hidden") return "";
			if (e.type === "radio" || e.type === "checkbox") return `[${id(e)} ${e.type === "radio" ? "choice" : "box"}${e.checked ? " chosen" : ""}${off}]`;
			if (/^(submit|button|reset|image)$/.test(e.type)) return `[${id(e)} button ${clean(e.value || e.alt)}${off}]`;
			return `[${id(e)} ${e.type === "text" ? "field" : e.type} "${e.type === "password" ? (e.value ? "filled" : "") : e.value}"${e.labels?.length ? "" : ` ${clean(e.getAttribute("aria-label") || e.placeholder || e.name)}`}${off}]`;
		}
		if (tag === "TEXTAREA") return `[${id(e)} text "${e.value}"${off}]`;
		if (tag === "SELECT") return `[${id(e)} list "${clean(e.selectedOptions[0]?.text)}" of ${[...e.options].slice(0, 40).map(o => clean(o.text)).join(" / ")}${off}]`;
		const kind = tag === "A" && e.href ? "link" : tag === "BUTTON" || tag === "SUMMARY" ? "button" : roles[role] ?? (e.isContentEditable && !e.parentElement?.isContentEditable ? "text" : e.hasAttribute("onclick") ? "button" : e.closest("[role=grid]") && tag === "TD" ? "cell" : hand(e) ? "thing" : "");
		if (!kind) return null;
		const state = e.getAttribute("aria-checked") === "true" || e.getAttribute("aria-selected") === "true" || e.getAttribute("aria-current") ? " chosen" : e.getAttribute("aria-expanded") === "true" ? " open" : "";
		return `[${id(e)} ${kind} ${clean(e.innerText || e.getAttribute("aria-label") || e.title || e.querySelector("img")?.alt).slice(0, 90)}${state}${off}]`;
	}
	function read() {
		const lines = [], frames = [];
		let line = "";
		const end = () => (clean(line) && lines.push(clean(line)), (line = ""));
		const walk = n => {
			if (n.nodeType === 3) return void (line += n.data);
			if (n.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(n.tagName) || !visible(n)) return;
			if (/^I?FRAME$/.test(n.tagName)) return end(), frames.push(id(n)), void lines.push(`\0${id(n)}`);
			const t = told(n);
			if (t !== null) return void (line += ` ${t} ${n.tagName === "TD" ? "| " : ""}`);
			const kind = getComputedStyle(n).display;
			if (n.tagName === "BR") return end();
			const cell = kind === "table-cell";
			const block = !cell && !kind.startsWith("inline") && kind !== "contents";
			if (block) end();
			if (/^H[1-6]$/.test(n.tagName)) line += "# ";
			if (n.tagName === "IMG" && n.alt) line += ` (picture: ${clean(n.alt)}) `;
			for (const c of inside(n)) walk(c);
			if (cell) line += " | ";
			if (block) end();
		};
		if (document.body) walk(document.body);
		end();
		return { lines: lines.map(l => l.replace(/ \|$/, "")), frames, title: document.title, url: location.href, below: Math.max(0, document.documentElement.scrollHeight - innerHeight - scrollY) };
	}
	/** By number, or by the words the person would see: the smallest visible thing that says them. */
	function find(at) {
		if (/^\[?\d+\]?$/.test(at)) return byId.get(Number(at.replace(/\D/g, "")))?.deref();
		const want = clean(at).toLowerCase(), found = [];
		const look = n => {
			for (const e of inside(n)) {
				if (e.nodeType !== 1 || /^(SCRIPT|STYLE|HEAD)$/.test(e.tagName) || !visible(e)) continue;
				const says = clean(e.innerText ?? e.textContent).toLowerCase();
				const named = e.getAttribute("aria-labelledby")?.split(" ").map(i => e.getRootNode().getElementById(i)?.textContent).join(" ");
				const name = clean(named || e.getAttribute("aria-label") || e.placeholder).toLowerCase();
				if (name === want) found.push([-1, e]);
				else if (says === want) found.push([0, e]);
				else if (says.includes(want) && says.length < want.length + 60) found.push([says.length - want.length, e]);
				look(e);
			}
		};
		look(document);
		const least = Math.min(...found.map(f => f[0]));
		// One inside the other is one thing. Two apart are two, and choosing would be guessing.
		const same = found.filter(f => f[0] === least).map(f => f[1]);
		const apart = same.filter(e => !same.some(o => o !== e && e.contains(o)));
		if (apart.length > 1) throw new Error(`many:${apart.length}`);
		const e = apart[0];
		// The name of a field stands for the field.
		return e?.closest("label")?.control ?? e;
	}
	const box = e => {
		const r = e.getClientRects()[0] ?? e.getBoundingClientRect();
		return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, top: r.y, wide: r.width };
	};
	const top = (x, y) => {
		let e = document.elementFromPoint(x, y);
		while (e?.shadowRoot?.elementFromPoint(x, y) && e.shadowRoot.elementFromPoint(x, y) !== e) e = e.shadowRoot.elementFromPoint(x, y);
		return e;
	};
	const holds = (a, b) => {
		for (let n = b; n; n = n.parentNode ?? n.host) if (n === a) return true;
		return false;
	};
	globalThis.agent = {
		read,
		/** The model has just been given this page: its numbers mean what is written there now. */
		keep: () => void (shown = new Map(now)),
		quiet: () => performance.now() - changed,
		element: n => byId.get(n)?.deref(),
		where: at => (at = find(String(at))) && box(at),
		has: at => !!find(at)?.isConnected,
		place(at) {
			const e = find(at);
			if (!e?.isConnected) return null;
			const n = /^\[?\d+\]?$/.test(at) ? Number(at.replace(/\D/g, "")) : 0;
			if (shown.has(n) && shown.get(n) !== says(e)) return { other: says(e) || "nothing" };
			e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
			for (const one of [e, ...(e.labels ?? [])]) {
				const p = box(one), t = top(p.x, p.y);
				if (/^I?FRAME$/.test(e.tagName) || (t && (holds(one, t) || holds(t, one)))) return p;
			}
			const p = box(e), over = top(p.x, p.y);
			return { covered: clean(over?.innerText).slice(0, 80) || "something without words" };
		},
		/** What the site calls this control, never what is written in it. Nothing for what is not a control. */
		name(at) {
			const e = find(at)?.closest?.("a,button,input,select,textarea,summary,[role]");
			if (!e) return null;
			const by = e.getAttribute("aria-labelledby")?.split(" ").map(i => e.getRootNode().getElementById(i)?.textContent).join(" ");
			const label = e.labels?.[0]?.cloneNode(true);
			label?.querySelectorAll("input,select,textarea").forEach(x => x.remove());
			const kind = told(e)?.match(/^\[\d+ (\w+)/)?.[1];
			return kind ? { kind, name: clean(by || e.getAttribute("aria-label") || label?.textContent || (/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) ? e.placeholder || e.name : e.innerText)).slice(0, 60) } : null;
		},
		names: () => [...new Set([...document.querySelectorAll("a,button,input,select,textarea,summary,[role]")].filter(visible).map(e => globalThis.agent.name(String(id(e)))?.name).filter(Boolean))],
		kind: at => {
			const e = find(at);
			return e?.tagName === "SELECT" ? "list" : /^(date|time|month|week|datetime-local|color|range)$/.test(e?.type) ? "value" : e?.matches?.("input,textarea,[contenteditable]") ? "text" : "";
		},
		/** What cannot be typed the same way on every computer: lists of the system, dates. */
		set(at, value) {
			const e = find(at);
			if (e.tagName === "SELECT") {
				const o = [...e.options].find(o => clean(o.text).toLowerCase() === clean(value).toLowerCase()) ?? [...e.options].find(o => clean(o.text).toLowerCase().includes(clean(value).toLowerCase()));
				if (!o) return `The list has: ${[...e.options].map(o => clean(o.text)).join(" / ")}`;
				e.value = o.value;
			} else {
				e.value = value;
				if (e.value !== value) return `A ${e.type} is written like ${{ date: "2027-01-31", time: "09:30", month: "2027-01", "datetime-local": "2027-01-31T09:30" }[e.type] ?? "a number"}.`;
			}
			e.dispatchEvent(new Event("input", { bubbles: true }));
			e.dispatchEvent(new Event("change", { bubbles: true }));
			return "";
		},
		empty(at) {
			const e = find(at);
			e.focus();
			if (e.select) e.select();
			else getSelection().selectAllChildren(e);
		},
	};
});

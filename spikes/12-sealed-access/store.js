// Runs in a page of a site's origin: everything that origin keeps in the browser, taken out and put back.
({
	async dump() {
		const ask = r => new Promise((done, fail) => ((r.onsuccess = () => done(r.result)), (r.onerror = () => fail(r.error))));
		const bytes = b => new Uint8Array(b).toBase64();
		/** What is not plain JSON is written with a tag. A key that cannot leave the browser throws. */
		const pack = async v => {
			if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)) return v;
			if (v === undefined) return { $: "undefined" };
			if (typeof v === "number" || typeof v === "bigint") return { $: typeof v, v: String(v) };
			if (v instanceof CryptoKey) {
				if (!v.extractable) throw new Error("held");
				const algorithm = { ...v.algorithm, ...(v.algorithm.hash && { hash: v.algorithm.hash.name }) };
				return { $: "key", type: v.type, v: await crypto.subtle.exportKey("jwk", v), algorithm, usages: v.usages };
			}
			if (v instanceof Date) return { $: "date", v: v.getTime() };
			if (v instanceof Blob) return { $: "blob", type: v.type, v: bytes(await v.arrayBuffer()) };
			if (v instanceof ArrayBuffer) return { $: "buffer", v: bytes(v) };
			if (ArrayBuffer.isView(v)) return { $: "view", of: v.constructor.name, v: bytes(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
			if (Array.isArray(v)) return Promise.all(v.map(pack));
			if (v instanceof Map || v instanceof Set) return { $: v instanceof Map ? "map" : "set", v: await pack([...v]) };
			const entries = await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await pack(x)]));
			return "$" in v ? { $: "object", v: entries } : Object.fromEntries(entries);
		};
		const idb = [];
		let held = 0;
		for (const { name } of await indexedDB.databases()) {
			const db = await ask(indexedDB.open(name));
			const stores = [];
			for (const each of db.objectStoreNames) {
				const o = db.transaction(each).objectStore(each);
				const indexes = [...o.indexNames].map(n => o.index(n)).map(({ name, keyPath, unique, multiEntry }) => ({ name, keyPath, unique, multiEntry }));
				const { keyPath, autoIncrement } = o;
				const [keys, values] = await Promise.all([ask(o.getAllKeys()), ask(o.getAll())]);
				const rows = [];
				for (let i = 0; i < keys.length; i++) {
					try {
						rows.push([await pack(keys[i]), await pack(values[i])]);
					} catch {
						held++;
					}
				}
				stores.push({ name: each, keyPath, autoIncrement, indexes, rows });
			}
			idb.push({ name, version: db.version, stores });
			db.close();
		}
		const registered = (await navigator.serviceWorker?.getRegistrations()) ?? [];
		const workers = registered.map(r => ({ scope: r.scope, script: (r.active ?? r.waiting ?? r.installing).scriptURL }));
		return { local: Object.entries(localStorage), idb, workers, held };
	},
	async load({ local, idb, workers }) {
		const bytes = s => Uint8Array.fromBase64(s);
		const unpack = async v => {
			if (Array.isArray(v)) return Promise.all(v.map(unpack));
			if (v === null || typeof v !== "object") return v;
			if (!("$" in v)) return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await unpack(x)])));
			if (v.$ === "object") return Object.fromEntries(await Promise.all(v.v.map(async ([k, x]) => [k, await unpack(x)])));
			if (v.$ === "undefined") return undefined;
			if (v.$ === "number") return Number(v.v);
			if (v.$ === "bigint") return BigInt(v.v);
			if (v.$ === "date") return new Date(v.v);
			if (v.$ === "blob") return new Blob([bytes(v.v)], { type: v.type });
			if (v.$ === "buffer") return bytes(v.v).buffer;
			if (v.$ === "view") return new globalThis[v.of](bytes(v.v).buffer);
			if (v.$ === "map") return new Map(await unpack(v.v));
			if (v.$ === "set") return new Set(await unpack(v.v));
			return crypto.subtle.importKey("jwk", v.v, v.algorithm, true, v.usages);
		};
		for (const [k, v] of local) localStorage.setItem(k, v);
		for (const d of idb) {
			const db = await new Promise((done, fail) => {
				const r = indexedDB.open(d.name, d.version);
				r.onupgradeneeded = () => {
					for (const s of d.stores) {
						const o = r.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
						for (const i of s.indexes) o.createIndex(i.name, i.keyPath, i);
					}
				};
				r.onsuccess = () => done(r.result);
				r.onerror = () => fail(r.error);
			});
			for (const s of d.stores) {
				const rows = await Promise.all(s.rows.map(async ([k, v]) => [await unpack(k), await unpack(v)]));
				const tx = db.transaction(s.name, "readwrite");
				for (const [k, v] of rows) s.keyPath === null ? tx.objectStore(s.name).put(v, k) : tx.objectStore(s.name).put(v);
				await new Promise((done, fail) => ((tx.oncomplete = done), (tx.onerror = () => fail(tx.error))));
			}
			db.close();
		}
		for (const { scope, script } of workers) {
			const r = await navigator.serviceWorker.register(script, { scope });
			const w = r.installing ?? r.waiting ?? r.active;
			if (w.state !== "activated") await new Promise(done => w.addEventListener("statechange", () => /activated|redundant/.test(w.state) && done()));
		}
	},
})

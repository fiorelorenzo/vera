/* The core of the app, stood in at `invoke`: what the Rust core answers and tells, kept in the page's own storage so
   that loading the page again is starting the app again. A test sets `window.__seed` before this runs, and moves the
   world through `window.core`. */
(() => {
	const seed = window.__seed;
	const KEPT = "core";
	const state = JSON.parse(localStorage.getItem(KEPT) ?? "null") ?? {
		account: "luca",
		spaces: [{ id: "s1", kind: "personal", name: "Luca", role: "owner" }],
		conversations: [],
		messages: {},
		returned: [],
		drafts: {},
		/* The files that wait in each field. */
		attached: {},
		connection: "online",
		access: { is: "signed_in" },
		account_of: {
			id: "luca",
			name: "Luca Ferri",
			email: "luca@example.com",
			passkeys: 2,
			local: false,
			codes_left: 8,
			code_used_at: null,
			held_until: null,
			another: false,
			waiting: [],
			finger_added_at: null,
		},
		/* What the way in of the server offers, and what this device remembers. */
		entrance: { mail: true, outside: "Google", finger: null, numbers_sent_to: null },
		passkeys: [],
		devices: [
			{ id: "d1", name: "studio", kind: "desktop", used_at: Date.now(), made_at: 0, current: true, held_until: null },
			{
				id: "d2",
				name: "iPhone",
				kind: "phone",
				used_at: Date.now() - 172800000,
				made_at: 0,
				current: false,
				held_until: null,
			},
		],
		/* The computers each device had let in, and the codes computers are showing. */
		letIn: {},
		codes: {},
		computers: [],
		todo: { pending: [], kept: 0, account: 0, invited: false, joined: null },
		/* Model accounts: what the server lists, what each plan has left, and the sign-ins the core follows. */
		providers: [],
		accounts: [],
		/* The models the accounts have, what each profile takes of them, and what was chosen, by agent. */
		offered: [],
		profiles: {},
		choices: {},
		/* Nothing for a person who has not both a plan and an account paid by use. */
		paidGoesOn: null,
		usage: {},
		plans: [],
		signIns: [],
		...seed.state,
	};
	const save = () => localStorage.setItem(KEPT, JSON.stringify(state));
	const callbacks = new Map();
	const watches = new Map();
	const calls = [];
	/* The bytes of what was attached here: gone when the page is loaded again, as the names are not. */
	const contents = new Map();
	let next = 1;
	state.sent ??= 0;
	/* The idle time of the browser, given out by the test one piece at a time. */
	if (seed.idle) {
		window.idle = [];
		window.requestIdleCallback = (work) => window.idle.push(work);
		window.cancelIdleCallback = (id) => {
			window.idle[id - 1] = undefined;
		};
	}

	const tell = (watch, message) => callbacks.get(watch.channel)?.({ index: watch.sent++, message });
	/* What each kind of work gets of the choice, as the server works it out. */
	const choicesOf = (agent) => {
		const choice = state.choices[agent ?? ""] ?? state.choices[""] ?? { profile: "balanced", chains: {} };
		const shown = (pick) =>
			state.offered.find((one) => one.pick.account === pick.account && one.pick.model === pick.model) ?? {
				pick,
				provider: "",
				name: pick.model,
				account: null,
				state: "removed",
				back_at: null,
				by_use: false,
				images: null,
			};
		/* Which of them takes pictures is the server's to say: a model here does not where it is seeded so. */
		const unseeing = (chain) => {
			const model = chain.find((one) => one.state === "ready");
			if (model?.images !== false) return null;
			const other = state.offered.find((one) => one.images && one.state === "ready");
			const rest = chain.filter((one) => one !== model);
			const instead = other && {
				model: other,
				chain: [other.pick, model.pick, ...rest.map((one) => one.pick)],
			};
			return { model, instead: instead ?? null };
		};
		return {
			choice,
			own: Boolean(agent && state.choices[agent]),
			rows: ["chat", "complex", "simple", "reviewer", "check"].map((kind) => {
				const chain = (choice.chains[kind] ?? state.profiles[choice.profile]?.[kind] ?? []).map(shown);
				return { kind, chain, unseeing: unseeing(chain) };
			}),
			offered: state.offered,
			unlisted: false,
			paid_goes_on: state.paidGoesOn,
		};
	};
	const listing = () => ({
		account: state.account,
		spaces: state.spaces,
		conversations: state.conversations
			.map((c) => ({
				waiting: false,
				behind: false,
				yours: true,
				chat: false,
				origin: null,
				unseen: null,
				computer: null,
				reach: "private",
				...c,
				unsent: (state.messages[c.id] ?? []).filter((m) => m.state === "waiting").length,
			}))
			.sort((a, b) => b.at - a.at),
		returned: state.returned.map((r) => ({ files: [], ...r })),
		sent: state.sent,
	});
	const each = (what, say) => {
		for (const watch of watches.values()) if (watch.what === what) tell(watch, say(watch));
	};
	const listed = () => {
		save();
		each("list", listing);
	};
	/** Tells whoever watches a conversation everything from a place on. */
	const from = (conversation, at) => {
		for (const watch of watches.values())
			if (watch.what === "talk" && watch.conversation === conversation)
				tell(watch, [{ change: "from", from: at, messages: (state.messages[conversation] ?? []).slice(at) }]);
	};
	const offline = () => state.connection !== "online";
	state.work ??= {};
	state.standing ??= {};
	const standing = (conversation) => ({
		pending: [],
		never_read: [],
		aside: [],
		behind: [],
		now: null,
		sending: [],
		refused: [],
		...state.standing[conversation],
	});
	/** Tells whoever watches the work of a conversation all of it. */
	const worked = (conversation) => {
		save();
		for (const watch of watches.values())
			if (watch.what === "work" && watch.conversation === conversation)
				tell(watch, [
					{ change: "from", from: 0, work: state.work[conversation] ?? [] },
					{ change: "state", state: standing(conversation) },
				]);
	};
	/** An action of the person: kept beside the work until the server has it, which here only a test says. */
	const act = (conversation, send) => {
		state.standing[conversation] = { ...state.standing[conversation] };
		const held = state.standing[conversation];
		held.sending = [...(held.sending ?? []), { conversation, action: `x${next++}`, ...send }];
		worked(conversation);
	};
	const words = (conversation, message, later) => {
		const held = { ...state.standing[conversation] };
		held.pending = [...(held.pending ?? []), { message, later, held: false }];
		state.standing[conversation] = held;
		worked(conversation);
	};
	const access = (now) => {
		state.access = now;
		save();
		each("access", () => now);
	};
	/* What was asked and not done, as the core keeps it. `seed.refuse` names the commands the server refuses. */
	const about = (todo) => todo.device ?? todo.computer ?? todo.what;
	const stands = () => {
		save();
		each("standing", () => structuredClone(state.todo));
	};
	const drop = (todo) => {
		state.todo.pending = state.todo.pending.filter((p) => about(p.todo) !== about(todo));
	};
	const ask = (command, todo, done) => {
		drop(todo);
		const failed = seed.refuse?.[command];
		if (failed) state.todo.pending.push({ todo, failed, running: false });
		else done();
		stands();
		return !failed;
	};
	const signingIn = () => {
		save();
		each("signIns", () => structuredClone(state.signIns));
	};
	const dropSignIn = ({ id }) => {
		state.signIns = state.signIns.filter((s) => s.sign_in.id !== id);
		signingIn();
	};
	const signedOut = (gone) => {
		for (const computer of gone.flatMap((device) => state.letIn[device.id] ?? []))
			state.todo.pending.push({
				todo: { what: "decide", computer: computer.id, name: computer.name },
				failed: null,
				running: false,
			});
		state.devices = state.devices.filter((device) => !gone.includes(device));
	};

	const commands = {
		about: () => ({ version: "0.0.0", protocol: 1 }),
		permissions: () => state.permissions ?? { mode: "auto" },
		rules: () => state.rules ?? [],
		forget_rule: ({ rule }) => {
			state.rules = (state.rules ?? []).filter((one) => one.id !== rule);
			save();
		},
		set_permissions: ({ defaults }) => {
			state.permissions = defaults;
			save();
		},
		limits: () => ({ message: seed.longest ?? 262144, title: 200, file: 26214400, files: 10 }),
		drafts: () =>
			[...new Set([...Object.keys(state.drafts), ...Object.keys(state.attached)])].map((field) => ({
				conversation: field || null,
				text: state.drafts[field] ?? "",
				files: state.attached[field] ?? [],
			})),
		/* The bytes of a file are the body of the call; its name and field are its headers, as the app sends them. */
		attach_file: (body, { headers }) => {
			const name = decodeURIComponent(headers.name);
			const field = headers.field ?? "";
			const held = state.attached[field] ?? [];
			if (body.byteLength > 26214400 || held.length >= 10) throw "too_long";
			const ends = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
			const media = { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp", pdf: "pdf" }[ends] ?? "other";
			const file = { id: `f${Date.now()}-${next++}`, name, bytes: body.byteLength, media };
			contents.set(file.id, new Uint8Array(body).slice().buffer);
			state.attached[field] = [...held, file];
			save();
			return file;
		},
		detach_file: ({ file }) => {
			for (const [field, held] of Object.entries(state.attached)) {
				state.attached[field] = held.filter((f) => f.id !== file);
				if (!state.attached[field].length) delete state.attached[field];
			}
			save();
		},
		move_files: ({ from, to }) => {
			const moved = state.attached[from ?? ""] ?? [];
			if (!moved.length) return;
			state.attached[to ?? ""] = [...(state.attached[to ?? ""] ?? []), ...moved];
			delete state.attached[from ?? ""];
			save();
		},
		refill_files: ({ field, files }) => {
			const key = field ?? "";
			const again = files.map((file) => ({ ...file, id: `f${Date.now()}-${next++}` }));
			state.attached[key] = [...(state.attached[key] ?? []), ...again];
			save();
			return again;
		},
		file_content: ({ file }) => {
			const held = contents.get(file.id) ?? seed.contents?.[file.id];
			if (!held) throw "offline";
			if (typeof held !== "string") return held.slice(0);
			return Uint8Array.from(atob(held), (c) => c.charCodeAt(0)).buffer;
		},
		save_file: () => "/Users/luca/Downloads/file",
		show_file: () => null,
		open_file: () => null,
		drag_file: () => null,
		set_draft: ({ conversation, text }) => {
			if (text) state.drafts[conversation ?? ""] = text;
			else delete state.drafts[conversation ?? ""];
			save();
		},
		watch_list: ({ to }) => watch({ what: "list", channel: to.id }, listing()),
		watch_connection: ({ to }) => watch({ what: "connection", channel: to.id }, state.connection),
		watch_conversation: ({ conversation, to }) =>
			watch(
				{ what: "talk", conversation, channel: to.id },
				seed.unreadable
					? [{ change: "unreadable" }]
					: [{ change: "from", from: 0, messages: state.messages[conversation] ?? [] }],
			),
		watch_work: ({ conversation, to }) =>
			watch({ what: "work", conversation, channel: to.id }, [
				{ change: "from", from: 0, work: state.work[conversation] ?? [] },
				{ change: "state", state: standing(conversation) },
			]),
		chat: ({ agent }) => {
			let there = state.conversations.find((c) => c.chat && c.agent === agent);
			if (!there) {
				there = {
					id: `chat-${agent}`,
					space: "s1",
					title: "",
					chat: true,
					agent,
					reach: "private",
					last: 0,
					at: Date.now(),
					waiting: offline(),
				};
				state.conversations.push(there);
				state.messages[there.id] ??= [];
				listed();
			}
			return there.id;
		},
		seen: ({ conversation }) => {
			const found = state.conversations.find((c) => c.id === conversation);
			if (found) found.unseen = null;
			listed();
		},
		start_with: ({ space, title, reach, agent, origin, folder }) => {
			const id = commands.start({ space, title, reach });
			state.conversations.find((c) => c.id === id).agent = agent;
			state.conversations.find((c) => c.id === id).origin = origin ?? null;
			state.conversations.find((c) => c.id === id).folder = folder ?? null;
			listed();
			return id;
		},
		retry: ({ conversation, text }) => commands.say({ conversation, text }),
		queue: ({ conversation, text, field }) => {
			const id = commands.say({ conversation, text, field });
			words(conversation, id, true);
			return id;
		},
		send_now: ({ conversation, message }) => act(conversation, { do: "send_now", message }),
		take_back: ({ conversation, message }) => {
			const messages = state.messages[conversation] ?? [];
			if (messages.some((m) => m.id === message && m.state === "waiting"))
				commands.dismiss({ asked: { kind: "message", conversation, message } });
			act(conversation, { do: "take_back", message });
		},
		stop: ({ conversation }) => act(conversation, { do: "stop", after: 0 }),
		decide: ({ conversation, request, decision }) => act(conversation, { do: "decide", request, decision }),
		answer: ({ conversation, request, answers }) => act(conversation, { do: "answer", request, answers }),
		answer_offer: ({ conversation, request, given }) => act(conversation, { do: "answer_offer", request, given }),
		work_in: ({ conversation, request, folder }) => act(conversation, { do: "work_in", request, folder }),
		dismiss_question: ({ conversation, request }) => act(conversation, { do: "dismiss", request }),
		stop_running: ({ conversation, running }) => act(conversation, { do: "stop_running", running }),
		open_step: ({ step }) => (offline() ? null : (state.details?.[step] ?? null)),
		unwatch: ({ id }) => void watches.delete(id),
		start: ({ space, title, reach }) => {
			const id = `c${Date.now()}-${next++}`;
			state.conversations.push({ id, space, title, reach, last: 0, at: Date.now(), waiting: offline() });
			state.messages[id] = [];
			listed();
			return id;
		},
		/* The message is kept and the field it came from is emptied together. */
		say: ({ conversation, text, field }) => {
			// No field at all for words that were typed nowhere: `null` is the one that starts a conversation.
			const files = field === undefined ? [] : (state.attached[field ?? ""] ?? []);
			if (field !== undefined) {
				delete state.drafts[field ?? ""];
				delete state.attached[field ?? ""];
			}
			if (!offline()) state.sent++;
			state.messages[conversation] ??= [];
			const messages = state.messages[conversation];
			const id = `m${Date.now()}-${next++}`;
			messages.push({
				id,
				author: { kind: "person", id: state.account },
				at: Date.now(),
				text,
				state: offline() ? "waiting" : { over: "done" },
				files,
				sending: offline() && files.length ? 0 : null,
			});
			const talk = state.conversations.find((c) => c.id === conversation);
			if (talk) talk.at = Date.now();
			listed();
			from(conversation, messages.length - 1);
			return id;
		},
		dismiss: ({ asked }) => {
			state.returned = state.returned.filter((r) => JSON.stringify(r.asked) !== JSON.stringify(asked));
			if (asked.kind === "message") {
				const messages = state.messages[asked.conversation] ?? [];
				const at = messages.findIndex((m) => m.id === asked.message);
				if (at >= 0) {
					messages.splice(at, 1);
					from(asked.conversation, at);
				}
			}
			listed();
		},
		watch_access: ({ to }) => watch({ what: "access", channel: to.id }, state.access),
		/* On a machine of one's own, `owner` says who is let in with no account. */
		owner: () => state.owner ?? { is: "absent" },
		restart_vera: () => null,
		enter_as_owner: ({ name }) => {
			if (name) state.owner = { is: "known", name };
			access({ is: "signed_in" });
		},
		/* The way in: the numbers that work are 123456, and `newcomer` says the person is asked their name. */
		entrance: () => state.entrance,
		invitation: () => state.invitation ?? null,
		accept_invitation: () => {
			state.todo = { ...state.todo, invited: false, joined: state.invitation.team };
			stands();
		},
		forget_invitation: () => {
			state.todo = { ...state.todo, invited: false };
			if (state.access.is === "signed_out") access({ ...state.access, invited: false });
			stands();
		},
		joined_said: () => {
			state.todo = { ...state.todo, joined: null };
			stands();
		},
		ask_numbers: ({ email }) => {
			state.entrance = { ...state.entrance, numbers_sent_to: email };
			save();
		},
		forget_numbers: () => {
			state.entrance = { ...state.entrance, numbers_sent_to: null };
			save();
		},
		type_numbers: ({ code, name }) => {
			if (code !== "123456") throw state.typed ?? "wrong_numbers";
			if (state.newcomer && !name) return true;
			state.entrance = { ...state.entrance, numbers_sent_to: null };
			access({ is: "signed_in" });
			return false;
		},
		name_newcomer: () => access({ is: "signed_in" }),
		sign_in: () => access({ is: "waiting", note: null }),
		sign_in_outside: () => access({ is: "waiting", note: null }),
		come_back: () => access({ is: "waiting", note: null }),
		cancel_sign_in: () => access({ is: "signed_out", note: null, invited: false }),
		sign_out: () => access({ is: "signed_out", note: null, invited: false }),
		account: () => state.account_of,
		/* The fingerprint is kept in the browser: here it is there at once. */
		save_finger: () => {
			state.entrance = { ...state.entrance, finger: state.account_of.name };
			state.passkeys = [...state.passkeys, { id: `p${next++}`, made_at: Date.now(), used_at: null }];
			save();
		},
		passkeys: () => state.passkeys,
		remove_passkey: ({ id }) => {
			state.passkeys = state.passkeys.filter((p) => p.id !== id);
			save();
		},
		ask_codes: () => null,
		make_codes: ({ code }) => {
			if (code !== "123456") throw "wrong_numbers";
			state.account_of = { ...state.account_of, codes_left: 8 };
			save();
			return ["AB2C-DE3F-GH4J", "KM5N-PQ6R-ST7V", "WX8Y-Z29A-BC3D", "EF4G-HJ5K-MN6P"];
		},
		admit_device: ({ device }) => {
			state.devices = state.devices.map((d) => (d.id === device ? { ...d, held_until: null } : d));
			const waiting = state.account_of.waiting.filter((d) => d.id !== device);
			state.account_of = { ...state.account_of, waiting };
			state.todo = { ...state.todo, account: state.todo.account + 1 };
			stands();
		},
		devices: () => state.devices,
		watch_standing: ({ to }) => watch({ what: "standing", channel: to.id }, structuredClone(state.todo)),
		watch_team: ({ to }) =>
			watch({ what: "team", channel: to.id }, state.team ?? { agents: [], computers: state.computers, programs: [] }),
		sign_out_device: ({ device, name }) =>
			ask("sign_out_device", { what: "sign_out", device, name }, () =>
				signedOut(state.devices.filter((d) => d.id === device)),
			),
		sign_out_others: ({ devices }) =>
			ask("sign_out_others", { what: "sign_out_others", devices }, () =>
				signedOut(state.devices.filter((d) => !d.current)),
			),
		set_folder: ({ conversation, folder }) => {
			state.conversations = state.conversations.map((c) => (c.id === conversation ? { ...c, folder } : c));
			listed();
		},
		unshare_folder: ({ computer, folder }) => {
			state.computers = state.computers.map((c) =>
				c.id === computer && c.machine
					? { ...c, machine: { ...c.machine, folders: c.machine.folders.filter((f) => f.path !== folder) } }
					: c,
			);
			each("team", () => ({ agents: [], computers: state.computers, programs: [] }));
		},
		remove_computer: ({ computer, name }) =>
			ask("remove_computer", { what: "remove", computer, name }, () => {
				state.computers = state.computers.filter((c) => c.id !== computer);
				each("team", () => ({ agents: [], computers: state.computers, programs: [] }));
			}),
		give_up: ({ todo }) => {
			drop(todo);
			stands();
		},
		erase_kept: () => {
			state.todo.kept = 0;
			stands();
			return true;
		},
		/* This computer: `here` says whether it is connected, `null` where no runner comes with the app. */
		computer_here: () => state.here ?? null,
		upkeep: () => state.upkeep ?? { copy_failed: false, disk_low: false },
		/* The computer the app runs on and what it shares; `pick` is what the system's picker finds, or why not. */
		computer_local: () => state.local ?? null,
		pick_folder: () => {
			if (typeof state.pick === "string") throw state.pick;
			return state.pick ?? null;
		},
		share_folder: () => {
			const folders = [
				...state.local.folders,
				{ ...state.pick, work: true, usual: false, missing: false, not_shared: null },
			];
			state.local = { ...state.local, folders };
			save();
		},
		/* Says nothing by itself: the test moves it with `core.connecting`, which then never races a first word. */
		connect_computer: ({ to }) => {
			const id = next++;
			watches.set(id, { what: "connect", channel: to.id, sent: 0 });
			return id;
		},
		create_agent: ({ name, look }) => {
			const id = `a${next++}`;
			const team = state.team ?? { agents: [], computers: state.computers, programs: [] };
			state.team = { ...team, agents: [...team.agents, { id, name, look, space: null }] };
			save();
			each("team", () => state.team);
			return id;
		},
		look_computer: ({ code }) => {
			if (!state.codes[code]) throw "expired";
			return state.codes[code];
		},
		refuse_computer: () => null,
		approve_computer: ({ request }) => ({
			name: Object.values(state.codes).find((asking) => asking.request === request).name,
		}),
		open_ways: () => null,
		model_providers: () => state.providers,
		model_choices: ({ agent }) => choicesOf(agent),
		set_model_choice: ({ agent, choice }) => {
			state.choices[agent ?? ""] = choice;
			save();
			return choicesOf(agent);
		},
		go_on_job: () => {},
		stop_paying: () => {},
		set_paid_goes_on: ({ on }) => {
			state.paidGoesOn = on;
			save();
			return choicesOf(null);
		},
		forget_model_choice: ({ agent }) => {
			delete state.choices[agent];
			save();
		},
		model_accounts: () => state.accounts,
		/* What a plan has left, or the failure of asking. */
		model_usage: ({ id }) => {
			const usage = state.usage[id] ?? { plan: null, limits: [] };
			if (typeof usage === "string") throw usage;
			return usage;
		},
		name_model_account: ({ id, label }) => {
			state.accounts = state.accounts.map((a) => (a.id === id ? { ...a, label } : a));
			save();
		},
		remove_model_account: ({ id }) => {
			state.accounts = state.accounts.filter((a) => a.id !== id);
			save();
		},
		team_plans: () => state.plans,
		set_team_plan: ({ space, yes }) => {
			state.plans = yes ? [...state.plans, space] : state.plans.filter((id) => id !== space);
			save();
		},
		watch_model_sign_ins: ({ to }) => watch({ what: "signIns", channel: to.id }, structuredClone(state.signIns)),
		resume_model_sign_ins: () => null,
		/* A way with a warning starts only once it is accepted; what the sign-in then shows, the test says. */
		start_model_sign_in: ({ way, replaces, acceptRisk }) => {
			const all = (p) => [...p.ways, ...p.others];
			const of = state.providers.find((p) => all(p).some((w) => w.id === way));
			const warning = all(of).find((w) => w.id === way).warning;
			if (warning && !acceptRisk) return { is: "risk", warning };
			const id = `s${next++}`;
			state.signIns.push({
				sign_in: {
					id,
					way,
					provider: of.provider,
					replaces,
					version: 0,
					status: "working",
					show: null,
					ask: null,
					paste: false,
					rejected: false,
					progress: null,
					error: null,
					account: null,
				},
				offline: false,
				listening: false,
			});
			signingIn();
			return { is: "going", id };
		},
		tell_model_sign_in: () => null,
		cancel_model_sign_in: dropSignIn,
		forget_model_sign_in: dropSignIn,
		open_link: () => null,
		network_back: () => null,
		in_view: () => null,
	};

	/* Answered by a real core outside the page, when a test has one (`window.__bridge`). */
	const bridged = async (command, args) => {
		const { ok, err } = await window.__bridge(command, args);
		if (err !== undefined) throw err;
		return ok;
	};
	/* The sign-ins of that core, asked for again and again while they are watched. */
	const followed = (to) => {
		const id = watch({ what: "bridged", channel: to.id }, []);
		const held = watches.get(id);
		let last = "[]";
		const poll = async () => {
			if (!watches.has(id)) return;
			const now = await bridged("model_sign_ins", {});
			if (JSON.stringify(now) !== last) {
				last = JSON.stringify(now);
				tell(held, now);
			}
			setTimeout(poll, 100);
		};
		setTimeout(poll, 100);
		return id;
	};

	function watch(of, first) {
		const id = next++;
		const held = { ...of, sent: 0 };
		watches.set(id, held);
		setTimeout(() => tell(held, first));
		return id;
	}

	window.__TAURI_INTERNALS__ = {
		transformCallback(callback) {
			const id = next++;
			callbacks.set(id, callback);
			return id;
		},
		unregisterCallback(id) {
			callbacks.delete(id);
		},
		async invoke(command, args = {}, options) {
			calls.push([command, args]);
			if (seed.silent?.includes(command)) return new Promise(() => {});
			const wait = seed.slow?.[command];
			if (seed.fails?.[command]) {
				if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
				throw seed.fails[command];
			}
			const answer =
				seed.bridge && /model|team_plan/.test(command)
					? command === "watch_model_sign_ins"
						? followed(args.to)
						: await bridged(command, args)
					: commands[command](args, options);
			if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
			return answer;
		},
	};

	window.core = {
		state,
		calls,
		access,
		signIns(signIns) {
			state.signIns = signIns;
			signingIn();
		},
		connection(now) {
			state.connection = now;
			save();
			each("connection", () => now);
		},
		/** Everything waiting reaches the server. */
		sendAll() {
			for (const [conversation, messages] of Object.entries(state.messages)) {
				let first;
				messages.forEach((message, at) => {
					if (message.state !== "waiting") return;
					messages[at] = { ...message, state: { over: "done" }, sending: null };
					state.sent++;
					first ??= at;
				});
				if (first !== undefined) from(conversation, first);
			}
			for (const talk of state.conversations) talk.waiting = false;
			listed();
		},
		/** What the agent did and what stands beside it, whole. */
		work(conversation, work, beside) {
			state.work[conversation] = work;
			if (beside) state.standing[conversation] = beside;
			worked(conversation);
		},
		/** Where connecting this computer stands. */
		connecting(now) {
			each("connect", () => now);
		},
		team(team) {
			state.team = team;
			save();
			each("team", () => team);
		},
		add(conversation, ...more) {
			state.messages[conversation] ??= [];
			const messages = state.messages[conversation];
			const at = messages.length;
			messages.push(...more);
			save();
			from(conversation, at);
		},
		grow(conversation, id, text) {
			const messages = state.messages[conversation];
			const at = messages.findIndex((m) => m.id === id);
			messages[at] = { ...messages[at], text: messages[at].text + text };
			each("talk", (watch) => (watch.conversation === conversation ? [{ change: "grew", message: id, text }] : []));
		},
		put(conversation, id, change) {
			const messages = state.messages[conversation];
			const at = messages.findIndex((m) => m.id === id);
			messages[at] = { ...messages[at], ...change };
			from(conversation, at);
		},
		list(change) {
			Object.assign(state, change);
			listed();
		},
		gone(conversation) {
			state.conversations = state.conversations.filter((c) => c.id !== conversation);
			delete state.messages[conversation];
			from(conversation, 0);
			listed();
		},
	};
})();

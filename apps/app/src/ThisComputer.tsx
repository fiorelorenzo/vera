import {
	approveComputer,
	type Computer,
	type Connecting,
	computerHere,
	computerLocal,
	connectComputer,
	type Here,
	type JoinAsking,
	type LocalComputer,
	refuseComputer,
} from "@vera/client";
import { announce, Button, Icon, LanguageContext, Notice, Progress, useWords, words } from "@vera/ui";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Asking } from "./Asking";
import look from "./FirstUse.module.css";
import { failureOf, failures } from "./failures";
import join from "./Join.module.css";

const all = words({
	it: {
		title: "Questo computer",
		what: "Gli agenti possono lavorare qui.",
		connect: "Collega",
		starting: "Preparo il computer…",
		downloading: "Scarico il motore degli agenti",
		asking: "È il computer che stai usando: l'app lo collega solo se dici di sì.",
		yes: "Collega",
		no: "No",
		installing: "Avvio…",
		done: "è collegato.",
		retry: "Riprova",
	},
	en: {
		title: "This computer",
		what: "Agents can work here.",
		connect: "Connect",
		starting: "Getting the computer ready…",
		downloading: "Downloading the engine of the agents",
		asking: "This is the computer you are using: the app connects it only if you say yes.",
		yes: "Connect",
		no: "No",
		installing: "Starting…",
		done: "is connected.",
		retry: "Retry",
	},
});

export type ThisComputerState = ReturnType<typeof useThisComputer>;

/**
 * Connecting the computer the app runs on. Held by the shell, so that moving around the app does not give it up.
 * `computers` is the person's, and a change of theirs asks again whether this one is among them. With `connectNow` the
 * person has said yes already, and it is connected by itself.
 */
export function useThisComputer(computers: readonly Computer[], connectNow: boolean) {
	const language = useContext(LanguageContext);
	const [here, setHere] = useState<Here | null>(null);
	/** This computer and what it shares, as it says itself. */
	const [local, setLocal] = useState<LocalComputer | null>(null);
	const readLocal = useCallback(
		() =>
			computerLocal().then(setLocal, () => {
				// A device that runs no agents has no such command.
				setLocal(null);
			}),
		[],
	);
	const [now, setNow] = useState<Connecting>();
	const stop = useRef<() => void>(undefined);
	// Which computers there are, which are on and how many folders each shares: a change of any asks this one again.
	const known = computers.map((c) => `${c.id} ${c.on} ${c.machine?.folders.length ?? 0}`).join();
	// biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the person's computers change
	useEffect(() => {
		// A device that runs no agents, as a phone, has no such command.
		computerHere().then(setHere, () => setHere(null));
		void readLocal();
	}, [known, now?.is === "done"]);
	const end = useCallback(() => {
		stop.current?.();
		stop.current = undefined;
	}, []);
	useEffect(() => end, [end]);
	const connect = useCallback(() => {
		end();
		setNow({ is: "starting" });
		stop.current = connectComputer(language, setNow, (error) => setNow({ is: "failed", why: String(error) }));
	}, [end, language]);
	const refuse = useCallback(
		(asking: JoinAsking) => {
			refuseComputer(asking.request).catch(() => {});
			end();
			setNow(undefined);
		},
		[end],
	);
	// Once: a computer the person takes away afterwards stays away.
	const connected = useRef(false);
	useEffect(() => {
		if (!connectNow || here !== "not_connected" || connected.current) return;
		connected.current = true;
		connect();
	}, [connectNow, here, connect]);
	return { here, local, readLocal, now, connect, refuse };
}

/** The card that connects this computer, with the yes that lets it in. */
export function ThisComputer({ computer, level }: { computer: ThisComputerState; level: 2 | 3 }) {
	const Heading = `h${level}` as const;
	const say = useWords(all);
	const said = useWords(failures);
	const { now, connect, refuse } = computer;
	const [approving, setApproving] = useState(false);
	const [failed, setFailed] = useState<string>();
	const done = now?.is === "done" ? `${now.name} ${say.done}` : undefined;
	useEffect(() => {
		if (done) announce(done);
	}, [done]);
	const approve = async (asking: JoinAsking) => {
		setApproving(true);
		setFailed(undefined);
		try {
			await approveComputer(asking.request);
		} catch (error) {
			setFailed(said[failureOf(error)]);
		}
		setApproving(false);
	};
	const busy = now && now.is !== "done" && now.is !== "failed" && now.is !== "refused";

	return (
		<section className={look.card} aria-label={say.title}>
			<div className={look.step}>
				<Icon name="laptop" />
				<div className={look.text}>
					<Heading>{say.title}</Heading>
					<span>{done ?? say.what}</span>
				</div>
				{!busy && !done && (
					<Button kind="main" onClick={connect}>
						{now?.is === "failed" ? say.retry : say.connect}
					</Button>
				)}
			</div>
			{now?.is === "starting" && (
				<Notice tone="warning" icon="busy">
					{say.starting}
				</Notice>
			)}
			{now?.is === "downloading" && (
				<div className={look.progress}>
					<span>{say.downloading}</span>
					<Progress label={say.downloading} value={now.done} max={now.whole ?? now.done * 2} />
				</div>
			)}
			{now?.is === "asking" && (
				<div className={join.join}>
					<Asking
						asking={now.asking}
						yes={say.yes}
						no={say.no}
						busy={approving}
						onYes={() => approve(now.asking)}
						onNo={() => refuse(now.asking)}
						level={level === 2 ? 3 : 4}
					>
						{say.asking}
					</Asking>
				</div>
			)}
			{now?.is === "installing" && (
				<Notice tone="warning" icon="busy">
					{say.installing}
				</Notice>
			)}
			{now?.is === "failed" && <Notice tone="danger">{now.why}</Notice>}
			{failed && <Notice tone="warning">{failed}</Notice>}
		</section>
	);
}

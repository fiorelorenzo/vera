import type { Grounds, Mode } from "@vera/client";
import { Icon, type IconName, Menu, type MenuItem, useWords, words } from "@vera/ui";
import look from "./Mode.module.css";

const grounds = words({
	it: {
		folder: "Resta nella cartella del lavoro",
		harmless: "Comando noto, non fa danni",
		message: "Manda un messaggio ad altri",
		payment: "Spende soldi",
		publication: "Pubblica qualcosa",
		publishes: (branch: string, address: string, repository: string | null, one: boolean, replaces: boolean) =>
			`Invia il ramo ${branch}${one ? ", in un solo commit," : ""} a ${address}` +
			(repository ? ` e apre la pull request su ${repository}.` : ".") +
			(replaces ? " Sostituisce quello che avevi già pubblicato lì." : ""),
		no_model: "Nessun modello per controllarla",
		// The runner waits this long for the model that looks.
		slow: "Il controllo non ha risposto in 10 secondi",
		broken: "Il controllo non ha risposto come doveva",
		too_long: "Troppo lunga per controllarla",
		unkept: "Non può tenerne una copia prima di cambiarlo",
		said_no: "Era già stata rifiutata",
		your_rule: "Una tua regola vuole che chieda",
		yolo: "Yolo: va da sé",
		rule: "Passata per una tua regola",
	},
	en: {
		folder: "Stays in the folder of the work",
		harmless: "A known command that does no harm",
		message: "Sends a message to other people",
		payment: "Spends money",
		publication: "Publishes something",
		publishes: (branch: string, address: string, repository: string | null, one: boolean, replaces: boolean) =>
			`Sends the branch ${branch}${one ? ", as a single commit," : ""} to ${address}` +
			(repository ? ` and opens the pull request on ${repository}.` : ".") +
			(replaces ? " It replaces what you published there before." : ""),
		no_model: "No model to check it",
		slow: "The check did not answer within 10 seconds",
		broken: "The check did not answer as it should",
		too_long: "Too long to check",
		unkept: "No copy can be kept before changing it",
		said_no: "It was refused before",
		your_rule: "A rule of yours asks for it",
		yolo: "Yolo: goes on",
		rule: "Let through by a rule of yours",
	},
});

/** Why a call went on or is asked about, in a line: the model's own words when it was the one that looked. */
export function useGrounds(): (why: Grounds) => string {
	const say = useWords(grounds);
	return (why) => {
		switch (why.by) {
			case "model":
				return why.why;
			case "leaves":
				return say[why.kind];
			case "publishes":
				return say.publishes(why.branch, why.address, why.repository, why.squashed, why.replaces);
			default:
				return say[why.by];
		}
	};
}

export const modeWords = words({
	it: {
		permissions: "Permessi",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Chiedi",
		autoMore: "Decide da sé, nel dubbio chiede",
		yoloMore: "Va avanti senza chiedere, tranne per pagare, scrivere ad altri o pubblicare",
		askMore: "Chiede ogni volta",
		decided: "Cosa ha deciso",
		unwalled: "Su questo computer chiede ogni comando",
	},
	en: {
		permissions: "Permissions",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Ask",
		autoMore: "Decides by itself, asks in doubt",
		yoloMore: "Goes ahead without asking, except to pay, message others or publish",
		askMore: "Asks every time",
		decided: "What it decided",
		unwalled: "On this computer every command is asked",
	},
});

export const MODE_ICONS: Record<Mode, IconName> = { auto: "shield", yolo: "bolt", ask: "hand" };
const MODES: readonly Mode[] = ["auto", "yolo", "ask"];

/** Where in the conversation the mode changed. */
export function ModeLine({ mode }: { mode: Mode }) {
	const say = useWords(modeWords);
	return (
		<p className={look.line} data-mode={mode}>
			<Icon name={MODE_ICONS[mode]} />
			{`${say.permissions}: ${say[mode]}`}
		</p>
	);
}

/**
 * How much the agent of a conversation does before it asks: one drawing by the message field, and three choices of a
 * line each. Yolo keeps its own colour while it is on.
 */
export function ModeMenu({
	mode,
	onMode,
	unwalled = false,
	onDecided,
}: {
	mode: Mode;
	/** Nothing for who may only see it: someone else started the conversation. */
	onMode?: ((mode: Mode) => void) | undefined;
	/** The computer of the conversation has no wall: every command is asked, whatever the mode. */
	unwalled?: boolean;
	/** Opens what Auto and Yolo let through, when there is something to show. */
	onDecided?: (() => void) | undefined;
}) {
	const say = useWords(modeWords);
	const label = `${say.permissions}: ${say[mode]}`;
	const detail = (one: Mode) => (unwalled && one !== "ask" ? say.unwalled : say[`${one}More`]);
	const items: MenuItem[] = onMode
		? MODES.map((one) => ({
				id: one,
				label: say[one],
				detail: detail(one),
				art: (
					<span className={look.art} data-mode={one}>
						<Icon name={MODE_ICONS[one]} />
					</span>
				),
				checked: one === mode,
				onSelect: () => {
					if (one !== mode) onMode(one);
				},
			}))
		: [];
	if (onDecided) items.push({ id: "decided", label: say.decided, onSelect: onDecided });
	if (items.length === 0)
		return (
			<span className={look.mode} data-mode={mode} role="img" aria-label={label} title={label}>
				<Icon name={MODE_ICONS[mode]} />
			</span>
		);
	return (
		<Menu
			label={say.permissions}
			up
			items={items}
			trigger={(button) => (
				<button {...button} type="button" className={look.mode} data-mode={mode} aria-label={label} title={label}>
					<Icon name={MODE_ICONS[mode]} />
				</button>
			)}
		/>
	);
}

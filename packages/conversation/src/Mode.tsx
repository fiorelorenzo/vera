import type { Mode } from "@vera/client";
import { Icon, type IconName, Menu, type MenuItem, useWords, words } from "@vera/ui";
import look from "./Mode.module.css";

export const modeWords = words({
	it: {
		permissions: "Permessi",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Chiedi",
		autoMore: "Decide da sé e chiede nel dubbio",
		yoloMore: "Non chiede nulla, finché non lo spegni",
		askMore: "Chiede prima di ogni comando",
		decided: "Cosa ha deciso",
		unwalled: "Su questo computer chiede ogni comando",
	},
	en: {
		permissions: "Permissions",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Ask",
		autoMore: "Decides by itself, asks in doubt",
		yoloMore: "Asks nothing, until you turn it off",
		askMore: "Asks before every command",
		decided: "What it decided",
		unwalled: "On this computer every command is asked",
	},
});

export const MODE_ICONS: Record<Mode, IconName> = { auto: "shield", yolo: "bolt", ask: "hand" };
const MODES: readonly Mode[] = ["auto", "yolo", "ask"];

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

/** The screen of whoever is not in yet: the one who greets, and under it what there is to do. */
import { Face, type Mood } from "@vera/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import look from "./Way.module.css";

/* Where the button is, under the face. */
const TO_THE_BUTTON = [0, 0.9] as const;

/**
 * The face looks at what the person is about to press: `attends` goes on that button. A button that goes away says
 * nothing, so it is remembered with the step it belongs to.
 */
export function useAttention(step: string) {
	const [hovered, setHovered] = useState<string>();
	const [focused, setFocused] = useState<string>();
	return {
		attending: hovered === step || focused === step,
		attends: {
			onPointerEnter: () => setHovered(step),
			onPointerLeave: () => setHovered(undefined),
			onFocus: () => setFocused(step),
			onBlur: () => setFocused(undefined),
		},
	};
}

type Props = {
	/** They are in: the face hops as the screen leaves for Today, and `onArrived` says it has left. */
	arriving: boolean;
	onArrived(): void;
	mood: Mood | undefined;
	attending: boolean;
	children: ReactNode;
};

export function Way({ arriving, onArrived, mood, attending, children }: Props) {
	const screen = useRef<HTMLElement>(null);
	const arrived = useRef(onArrived);
	arrived.current = onArrived;
	// The screen itself has left, not one of the things on it that came in. Asked of its animation and not heard as an
	// event: a listener for those, anywhere on the page, has every wait wake the main thread.
	useEffect(() => {
		if (!arriving) return;
		let live = true;
		Promise.all((screen.current?.getAnimations() ?? []).map((leaving) => leaving.finished)).then(
			() => live && arrived.current(),
			// Taken away before it ended: nothing arrived.
			() => {},
		);
		return () => {
			live = false;
		};
	}, [arriving]);
	return (
		<main
			ref={screen}
			className={arriving ? `${look.way} ${look.arriving}` : look.way}
			aria-hidden={arriving || undefined}
			inert={arriving}
		>
			<Face
				look={{ colour: "yellow", character: "pebble" }}
				size="hero"
				lively
				mood={arriving ? "glad" : mood}
				gaze={attending && !arriving ? TO_THE_BUTTON : undefined}
			/>
			{children}
		</main>
	);
}

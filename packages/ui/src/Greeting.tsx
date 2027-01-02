import type { Look } from "@vera/client";
import { Button } from "./Button";
import { Face } from "./Face";
import look from "./Greeting.module.css";

/** What an agent says in a chat where nothing was said yet, with a few things to try, each one press. */
export function Greeting({
	look: chosen,
	text,
	tries,
}: {
	look: Look;
	/** One line, in the agent's voice. */
	text: string;
	tries: readonly { label: string; onTry(): void }[];
}) {
	return (
		<div className={look.greeting}>
			<Face look={chosen} size="hero" lively />
			<p>{text}</p>
			<div className={look.tries}>
				{tries.map((one) => (
					<Button key={one.label} onClick={one.onTry}>
						{one.label}
					</Button>
				))}
			</div>
		</div>
	);
}

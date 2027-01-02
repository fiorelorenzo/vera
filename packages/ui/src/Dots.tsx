import look from "./Waiting.module.css";

/**
 * The one mark of a wait, for a button, a line or a row. It takes the room of an icon and the colour of the words it
 * belongs to, and the words say what is waited for: it is not read aloud.
 */
export function Dots({ className = "" }: { className?: string | undefined }) {
	return (
		<span className={`${look.dots} ${className}`} data-wait="" aria-hidden="true">
			<i />
			<i />
			<i />
		</span>
	);
}

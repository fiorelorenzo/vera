import { logoOf } from "./logos";
import look from "./Models.module.css";

/** The first letters of a provider, where a logo would be. */
export function Mark({ provider, name }: { provider: string; name: string }) {
	const logo = logoOf(provider);
	return (
		<span className={look.mark} aria-hidden="true">
			{!logo ? (
				name.slice(0, 2)
			) : logo.colour ? (
				<img src={logo.src} alt="" />
			) : (
				<i style={{ maskImage: `url("${logo.src}")`, WebkitMaskImage: `url("${logo.src}")` }} />
			)}
		</span>
	);
}

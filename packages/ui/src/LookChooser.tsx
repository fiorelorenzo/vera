import type { Character, Colour, Look } from "@vera/client";
import { type ReactNode, useId, useState } from "react";
import { Dots } from "./Dots";
import { CHARACTERS, COLOURS, Face, type FaceState, stateWords } from "./Face";
import look from "./LookChooser.module.css";
import { useWords, words } from "./language";
import { useWaiting } from "./waits";

const characterWords = words<Record<Character, string>>({
	it: {
		pebble: "Ciottolo",
		drop: "Goccia di vetro",
		yarn: "Gomitolo",
		crystal: "Cristallo",
		lantern: "Lanterna",
		cloud: "Nuvola",
		shell: "Conchiglia",
		urchin: "Riccio di mare",
		jar: "Vaso",
		flame: "Fiamma",
		boat: "Barchetta",
		magnet: "Calamita",
		owl: "Gufetto",
		puffer: "Pesce palla",
		moth: "Falena",
		axolotl: "Axolotl",
	},
	en: {
		pebble: "Pebble",
		drop: "Glass drop",
		yarn: "Ball of yarn",
		crystal: "Crystal",
		lantern: "Lantern",
		cloud: "Cloud",
		shell: "Shell",
		urchin: "Sea urchin",
		jar: "Jar",
		flame: "Flame",
		boat: "Paper boat",
		magnet: "Magnet",
		owl: "Owlet",
		puffer: "Puffer fish",
		moth: "Moth",
		axolotl: "Axolotl",
	},
});
const colourWords = words<Record<Colour, string>>({
	it: {
		yellow: "Giallo",
		blue: "Blu",
		coral: "Corallo",
		green: "Verde",
		pink: "Rosa",
		cyan: "Ciano",
		sand: "Sabbia",
		olive: "Oliva",
	},
	en: {
		yellow: "Yellow",
		blue: "Blue",
		coral: "Coral",
		green: "Green",
		pink: "Pink",
		cyan: "Cyan",
		sand: "Sand",
		olive: "Olive",
	},
});
const chooserWords = words({
	it: {
		figure: "Aspetto",
		colour: "Colore",
		letter: "Solo una lettera",
		picture: "Una tua immagine",
		unread: "Questa immagine non si legge: scegline un'altra.",
		state: "Anteprima dello stato",
		reading: "Leggo l'immagine…",
	},
	en: {
		figure: "Look",
		colour: "Colour",
		letter: "Just a letter",
		picture: "A picture of yours",
		unread: "This picture cannot be read: choose another one.",
		state: "Preview of a state",
		reading: "Reading the picture…",
	},
});

/* A look is kept in at most 4096 bytes: a picture is made small until its address fits. */
const PICTURE_SIDE = 96;
const PICTURE_LIMIT = 3900;

/** The middle of the picture, square and small, as a `data:` address. */
async function small(file: File): Promise<string> {
	const picture = await createImageBitmap(file);
	const side = Math.min(picture.width, picture.height);
	const canvas = document.createElement("canvas");
	canvas.width = PICTURE_SIDE;
	canvas.height = PICTURE_SIDE;
	const paint = canvas.getContext("2d");
	if (!paint) throw new Error("no canvas");
	paint.drawImage(
		picture,
		(picture.width - side) / 2,
		(picture.height - side) / 2,
		side,
		side,
		0,
		0,
		PICTURE_SIDE,
		PICTURE_SIDE,
	);
	picture.close();
	/* A web view that cannot write WebP answers with a PNG, which is too large: JPEG then. */
	const kind = canvas.toDataURL("image/webp").startsWith("data:image/webp") ? "image/webp" : "image/jpeg";
	for (let quality = 0.86; quality > 0.05; quality -= 0.1) {
		const address = canvas.toDataURL(kind, quality);
		if (address.length <= PICTURE_LIMIT) return address;
	}
	throw new Error("the picture does not fit");
}

/** The states a look can be tried in. */
const STATES = ["listening", "working", "waiting", "done", "stopped", "asleep"] as const satisfies FaceState[];

/** Chooses how an agent looks: a character or a letter or a picture, and a colour. */
export function LookChooser({
	look: chosen,
	onChange,
	name,
	states = false,
	children,
}: {
	look: Look;
	onChange: (look: Look) => void;
	/** The agent's name, whose first letter is the mark for who wants something sober. */
	name: string;
	/** Lets the person see the face in each state, as while it works. */
	states?: boolean;
	/** What is asked between the face and its choices, as its name. */
	children?: ReactNode;
}) {
	const say = useWords(chooserWords);
	const characters = useWords(characterWords);
	const colours = useWords(colourWords);
	const group = useId();
	const [unread, setUnread] = useState(false);
	/* A large picture takes a while to be made small. */
	const [reading, setReading] = useState(false);
	const waiting = useWaiting(reading);
	const [shown, setShown] = useState<FaceState>("ready");
	const stateNames = useWords(stateWords);
	const { colour } = chosen;
	const letter = name.trim().charAt(0).toUpperCase() || "A";
	const figures: { key: string; label: string; of: Look; checked: boolean }[] = [
		...CHARACTERS.map((character) => ({
			key: character,
			label: characters[character],
			of: { colour, character },
			checked: "character" in chosen && chosen.character === character,
		})),
		{ key: "letter", label: say.letter, of: { colour, mark: letter }, checked: "mark" in chosen },
	];
	return (
		<div className={look.chooser}>
			<div className={look.preview}>
				<Face look={chosen} size="hero" name={name} state={shown} />
				{states && (
					<fieldset className={look.states}>
						<legend className="unseen">{say.state}</legend>
						{STATES.map((one) => (
							<button
								key={one}
								type="button"
								aria-pressed={one === shown}
								onClick={() => setShown(one === shown ? "ready" : one)}
							>
								{stateNames[one]}
							</button>
						))}
					</fieldset>
				)}
			</div>
			{children}
			<fieldset className={look.figures}>
				<legend>{say.figure}</legend>
				{figures.map((figure) => (
					<label key={figure.key} className={look.option} title={figure.label}>
						<input
							type="radio"
							name={`${group}figure`}
							aria-label={figure.label}
							checked={figure.checked}
							onChange={() => onChange(figure.of)}
						/>
						<Face look={figure.of} />
					</label>
				))}
				<label className={look.option} title={say.picture} data-checked={"picture" in chosen || undefined}>
					<input
						type="file"
						accept="image/*"
						aria-label={say.picture}
						onChange={(event) => {
							const file = event.target.files?.[0];
							event.target.value = "";
							if (!file) return;
							setUnread(false);
							setReading(true);
							small(file)
								.then(
									(picture) => onChange({ colour, picture }),
									() => setUnread(true),
								)
								.finally(() => setReading(false));
						}}
					/>
					{waiting ? (
						<Dots />
					) : "picture" in chosen ? (
						<Face look={chosen} />
					) : (
						<span className={look.add} aria-hidden="true" />
					)}
				</label>
			</fieldset>
			{waiting && <p role="status">{say.reading}</p>}
			{unread && <p role="alert">{say.unread}</p>}
			<fieldset className={look.colours}>
				<legend>{say.colour}</legend>
				{COLOURS.map((one) => (
					<label key={one} className={look.swatch} title={colours[one]} data-colour={one}>
						<input
							type="radio"
							name={`${group}colour`}
							aria-label={colours[one]}
							checked={one === colour}
							onChange={() => onChange({ ...chosen, colour: one })}
						/>
						<span />
					</label>
				))}
			</fieldset>
		</div>
	);
}

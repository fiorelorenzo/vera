/* The one eye system of every face. Vector only.
 *
 * - gaze: two springs. The eyes have a stiff one and move first, the body a soft one and follows.
 * - shape: an eye slides on the face, the one that turns away narrows, and it stretches along the way it travels.
 * - lids: the open part of the eye is cut between two curves, so the body's own material shows where it is shut.
 * - time: one timer for the whole page, only for faces that are seen; one frame loop only while something moves.
 * - cost: a face that is not large blinks with a second drawing of shut eyes over it, which only changes opacity:
 *   the compositor does that, and nothing is drawn again. Blinks are handed out one at a time, whatever the number of
 *   faces, and stop when the window is not in front or the battery is low.
 */
import { type Detail, type Drawing, type Eyes, radial } from "./drawings";

export type FaceState = "ready" | "working" | "waiting" | "done" | "stopped" | "asleep" | "listening";

/** What the one in front of the person is about, beside its state: only a lively face has moods. */
export type Mood = "curious" | "busy" | "sorry" | "glad";

type Pose = {
	/** How much of the eye each lid covers. */
	upper: number;
	lower: number;
	/** Size of the eye, and of the iris in it. */
	wide: number;
	pupil: number;
	/** The curve of a closed eye: 1 sleeps, bulging down, -1 smiles. */
	shut: 1 | -1;
	/** Lids falling to the outer corner. */
	slant: number;
	tilt: number;
	gaze: [number, number];
};

const OPEN = { wide: 1, pupil: 1, shut: 1, slant: 0, tilt: 0 } as const;
const STATES: Record<FaceState, Pose> = {
	ready: { ...OPEN, upper: 0.03, lower: 0, gaze: [0, 0] },
	working: { ...OPEN, upper: 0.24, lower: 0.17, pupil: 0.94, gaze: [-0.7, 0.55] },
	waiting: { ...OPEN, upper: 0, lower: 0, wide: 1.13, pupil: 1.16, gaze: [0, -0.15] },
	done: { ...OPEN, upper: 0.55, lower: 0.55, wide: 1.04, shut: -1, gaze: [0, 0] },
	stopped: { ...OPEN, upper: 0.5, lower: 0.04, wide: 0.95, pupil: 0.86, slant: 0.2, tilt: -7, gaze: [0, 0.75] },
	asleep: { ...OPEN, upper: 0.8, lower: 0.28, tilt: 3, gaze: [0, 0.2] },
	listening: { ...OPEN, upper: 0, lower: 0.1, wide: 1.06, pupil: 1.3, tilt: 8, gaze: [0.15, 0.25] },
};
/* Where the eyes of one at work go, and for how long. */
const READING: [x: number, y: number, ms: number][] = [
	[-0.75, 0.55, 380],
	[-0.25, 0.62, 300],
	[0.25, 0.55, 320],
	[0.75, 0.62, 420],
	[-0.75, 0.55, 360],
	[0, 0.6, 300],
	[0.65, -0.75, 1100],
	[-0.1, 0.55, 520],
];
/* Laid over the pose of the state. `glad` smiles, `sorry` has its lids fallen at the outer corners. */
const MOODS: Record<Mood, Partial<Pose>> = {
	curious: { wide: 1.07, pupil: 1.2, tilt: 8, gaze: [0.85, -0.15] },
	busy: { upper: 0.1, lower: 0.12, pupil: 0.96, gaze: [-0.7, 0.55] },
	sorry: { upper: 0.2, lower: 0.04, slant: 0.17, pupil: 1.22, tilt: -6, gaze: [0.1, 0.4] },
	glad: { upper: 0.55, lower: 0.55, wide: 1.06, shut: -1, gaze: [0, 0] },
};
/* How near the pointer has to come for a lively face to look at it, and for how long after it stops. */
const NEAR = 420;
const INTEREST = 1600;
const POINTS = 22;
/** The iris, as a share of the smaller side of the eye. */
const IRIS = 0.74;

const f = (value: number) => Math.round(value * 100) / 100;
const between = (a: number, b: number) => a + Math.random() * (b - a);

/* ---------- the shape of an eye ---------- */
function edge(kind: Eyes["kind"], u: number): [number, number] {
	const round = Math.sqrt(Math.max(0, 1 - u * u));
	if (kind === "squircle") {
		const h = Math.max(0, 1 - u ** 4) ** 0.25;
		return [-h, h];
	}
	if (kind === "dome") return [-round, 0.66 * Math.max(0, 1 - u ** 4) ** 0.25];
	if (kind === "box") {
		const h = Math.max(0, 1 - u ** 6) ** 0.2;
		return [-h, h];
	}
	if (kind === "facet") {
		const h = Math.min(1, (1.04 - Math.abs(u)) * 1.9);
		return [-h, h];
	}
	return [-round, round];
}

export type Spec = { x: number; y: number; rx: number; ry: number; kind: Eyes["kind"] };

/** The open part of an eye between its two lids, as a path around the eye's middle, and the edge of the upper lid. */
function opening({ rx, ry, kind }: Spec, upper: number, lower: number, slant: number, side: number) {
	const top: string[] = [];
	const bottom: string[] = [];
	const lid: string[] = [];
	for (let i = 0; i <= POINTS; i++) {
		const u = -Math.cos((Math.PI * i) / POINTS);
		const x = u * rx;
		const [t, b] = edge(kind, u);
		let y0 = t * ry;
		let y1 = b * ry;
		/* Lids are curves of their own: the upper one sags a little, the lower one arches. */
		const sag = 0.08 * ry * (1 - u * u) * Math.min(1, upper * 3);
		const cutTop = -ry + 2 * ry * upper + sag + slant * ry * u * side;
		const cutBottom = ry - 2 * ry * lower - 0.3 * ry * (1 - u * u) * Math.min(1, lower * 3);
		const covered = upper > 0.01 && cutTop > y0;
		if (covered) y0 = cutTop;
		if (lower > 0.01 && cutBottom < y1) y1 = cutBottom;
		if (y0 > y1) {
			y0 = (y0 + y1) / 2;
			y1 = y0;
		}
		top.push(`${f(x)} ${f(y0)}`);
		bottom.push(`${f(x)} ${f(y1)}`);
		/* The lid's edge is where it covers something, not the outline of the eye. */
		if (covered) lid.push(`${f(x)} ${f(y0)}`);
	}
	return { d: `M${top.join("L")}L${bottom.reverse().join("L")}Z`, lid };
}

/** The line of a closed eye, narrower than the eye so that two neighbours do not join into one. */
function closedLine({ rx, ry }: Spec, shut: 1 | -1) {
	const y = shut < 0 ? ry * 0.28 : ry * 0.05;
	const bend = shut * ry * (shut < 0 ? 1.05 : 0.7);
	return `M${f(-rx * 0.82)} ${f(y)}Q0 ${f(y + bend)} ${f(rx * 0.82)} ${f(y)}`;
}

/** Where each eye is on a drawing. In a small face eyes are larger and a little further apart. */
export function specs({ eyes }: Drawing, lod: Detail): Spec[] {
	const big = lod ? 1 : (eyes.small ?? 1.24);
	const apart = lod ? 0 : eyes.rx * (big - 1) + 0.6;
	return [eyes.l, eyes.r].map(([x, y], i) => {
		const size = big * ((i && eyes.second) || 1);
		return { x: x + (i ? apart : -apart), y, rx: eyes.rx * size, ry: eyes.ry * size, kind: eyes.kind };
	});
}

/* ---------- markup ---------- */
export function eyeMarkup(drawing: Drawing, spec: Spec, lod: Detail, id: string): string {
	const r = Math.min(spec.rx, spec.ry);
	const ir = r * IRIS;
	let inner: string;
	if (drawing.animal) {
		inner = lod
			? `<circle r="${f(ir)}" class="pupil"/><circle cx="${f(-ir * 0.3)}" cy="${f(-ir * 0.36)}" r="${f(ir * 0.25)}" class="spark"/>` +
				(lod > 1 ? `<ellipse cy="${f(ir * 0.56)}" rx="${f(ir * 0.5)}" ry="${f(ir * 0.18)}" class="glint"/>` : "")
			: `<circle r="${f(r * 0.64)}" class="pupil"/>`;
	} else {
		inner = lod
			? `<circle r="${f(ir)}" class="iris"/><circle r="${f(ir * 0.66)}" class="pupil"/>` +
				`<circle cx="${f(-ir * 0.32)}" cy="${f(-ir * 0.38)}" r="${f(ir * 0.3)}" class="spark"/>` +
				(lod > 1 ? `<circle cx="${f(ir * 0.36)}" cy="${f(ir * 0.36)}" r="${f(ir * 0.13)}" class="spark"/>` : "")
			: `<circle r="${f(ir * 0.92)}" class="pupil"/>`;
	}
	const shade =
		!drawing.animal && lod > 1
			? `<ellipse cy="${f(-spec.ry * 1.1)}" rx="${f(spec.rx * 1.3)}" ry="${f(spec.ry * 0.55)}" class="socket"/>`
			: "";
	return (
		`<g class="eye"><clipPath id="${id}"><path/></clipPath>` +
		`<path class="rim"/><g class="open"><path class="sclera"/><g clip-path="url(#${id})">${shade}<g class="ball">${inner}</g></g></g>` +
		`<path class="lash"/></g>`
	);
}

/**
 * Both eyes shut, drawn over the face and shown for the length of a blink. Over a body that is lit, each lid takes the
 * body's own light where it lies, so that no patch shows on the skin.
 */
export function lidMarkup(drawing: Drawing, lod: Detail, id: string): string {
	const eyes = specs(drawing, lod)
		.map((spec, i) => {
			const cover = opening({ ...spec, rx: spec.rx * 1.12, ry: spec.ry * 1.16 }, 0, 0, 0, 1).d;
			let lit = "";
			let paint = `class="${drawing.lid ?? "fa"}"`;
			if (drawing.light && lod) {
				/* The same light as the body's, seen from where this lid is. */
				const [x, y, r] = drawing.light;
				lit = radial(`${id}l${i}`, f(x - spec.x), f(y - spec.y), r);
				paint = `fill="url(#${id}l${i})"`;
			}
			return `<g transform="translate(${f(spec.x)} ${f(spec.y)})">${lit}<path d="${cover}" ${paint}/><path d="${closedLine(spec, 1)}" class="lash"/></g>`;
		})
		.join("");
	return `<g>${eyes}</g>`;
}

/* ---------- a face ---------- */
type Spring = { x: number; v: number; to: number };
const spring = (at = 0): Spring => ({ x: at, v: 0, to: at });
function step(s: Spring, k: number, c: number, dt: number): boolean {
	s.v += (k * (s.to - s.x) - c * s.v) * dt;
	s.x += s.v * dt;
	if (Math.abs(s.v) > 0.03 || Math.abs(s.to - s.x) > 0.006) return true;
	s.x = s.to;
	s.v = 0;
	return false;
}

function parts(root: Element, drawing: Drawing, lod: Detail) {
	const body = root.querySelector(".body") as SVGGElement;
	const cover = root.querySelector("[data-lids] > g") as SVGGElement | null;
	return {
		body,
		cover,
		covers: cover ? [...cover.children] : [],
		eyes: specs(drawing, lod).map((spec, i) => {
			const g = body.querySelectorAll(".eye")[i] as SVGGElement;
			const part = (name: string) => g.querySelector(name) as SVGElement;
			return {
				g,
				spec,
				side: i ? 1 : -1,
				clip: part("clipPath path"),
				rim: part(".rim"),
				sclera: part(".sclera"),
				ball: part(".ball"),
				lash: part(".lash"),
			};
		}),
	};
}

/** An eye of a face on the page: its elements and where it stands. */
type EyePart = {
	g: SVGGElement;
	spec: Spec;
	side: number;
	clip: SVGElement;
	rim: SVGElement;
	sclera: SVGElement;
	ball: SVGElement;
	lash: SVGElement;
};
type Moved = "gx" | "gy" | "bx" | "by" | "upper" | "lower" | "wide" | "pupil" | "slant" | "tilt" | "squash";
/** A face that is on the page. */
type Alive = Record<Moved, Spring> & {
	body: SVGGElement;
	cover: SVGGElement | null;
	covers: Element[];
	eyes: EyePart[];
	root: Element;
	drawing: Drawing;
	lod: Detail;
	small: boolean;
	state: FaceState | undefined;
	seen: boolean;
	/** When it may blink again. */
	rested: number;
	blinking: number;
	again: boolean;
	glanceAt: number;
	nodAt: number;
	reading: number;
	covered: string;
	/** The one in front of the person: it wakes, looks around and has small gestures of its own. */
	lively: boolean;
	mood: Mood | undefined;
	/** Where it is asked to look, before anything it would look at by itself. */
	held: readonly [number, number] | undefined;
	wakeAt: number;
	gestureAt: number;
	/** When a gesture that holds a pose lets it go. */
	restAt: number;
	/** Until when the pointer holds its eyes. */
	pointedAt: number;
};

function made(root: Element, drawing: Drawing, lod: Detail): Alive {
	return {
		...parts(root, drawing, lod),
		root,
		drawing,
		lod,
		/* Below a large face the way an eye travels is a pixel or two: it jumps, and one drawing is enough. */
		small: lod < 2,
		state: undefined,
		seen: typeof IntersectionObserver === "undefined",
		gx: spring(),
		gy: spring(),
		bx: spring(),
		by: spring(),
		upper: spring(),
		lower: spring(),
		wide: spring(1),
		pupil: spring(1),
		slant: spring(),
		tilt: spring(),
		squash: spring(),
		rested: 0,
		blinking: 0,
		again: false,
		glanceAt: 0,
		nodAt: 0,
		reading: 0,
		covered: "",
		lively: root.hasAttribute("data-lively"),
		mood: undefined,
		held: undefined,
		wakeAt: 0,
		gestureAt: 0,
		restAt: 0,
		pointedAt: 0,
	};
}

const faces = new Map<Element, Alive>();
const moving = new Set<Alive>();
let frame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let last = 0;
let blinkAt = 0;
let still = false;
let low = false;
let observer: IntersectionObserver | undefined;
let listening = false;

const eyesOpen = (face: Alive) => face.state !== "done" && face.state !== "asleep";
/** The window is in front of somebody: what a face does by itself is worth doing. */
const watched = () => !still && !low && !document.hidden && document.hasFocus();

function posed(face: Alive): Pose {
	const pose = STATES[face.state ?? "ready"];
	return face.mood ? { ...pose, ...MOODS[face.mood] } : pose;
}

/** Sets the springs towards the pose. */
function take(face: Alive) {
	const pose = posed(face);
	face.upper.to = pose.upper;
	face.lower.to = pose.lower;
	face.wide.to = pose.wide;
	face.pupil.to = pose.pupil;
	face.slant.to = pose.slant;
	face.tilt.to = pose.tilt;
	aim(face, ...(face.held ?? pose.gaze));
}

function lids(face: Alive, now: number): number {
	if (!face.blinking) return 0;
	const t = now - face.blinking;
	/* Shut in 75 ms, held 35, opened in 140. */
	if (t < 75) return (Math.max(0, t) / 75) ** 2;
	if (t < 110) return 1;
	if (t < 250) return (1 - (t - 110) / 140) ** 2;
	face.blinking = 0;
	if (face.again) {
		face.again = false;
		face.blinking = now + 70;
	}
	return 0;
}

function bodyTransform(face: Alive) {
	const lean = face.drawing.lean ?? 1;
	const s = face.squash.x * 0.16;
	const turn = face.bx.x * 3.2 * lean + face.tilt.x;
	return `translate(${f(face.bx.x * 2.6 * lean)} ${f(face.by.x * 1.8 * lean)}) translate(50 92) rotate(${f(turn)}) scale(${f(1 + s)} ${f(1 - s)}) translate(-50 -92)`;
}

function eyePlace(face: Alive, spec: Spec, side: number) {
	const gx = face.gx.x;
	const gy = face.gy.x;
	const speed = Math.hypot(face.gx.v, face.gy.v);
	const stretch = Math.min(0.24, speed * 0.028);
	const way = (Math.atan2(face.gy.v, face.gx.v) * 180) / Math.PI;
	/* The eye that turns away narrows, as on something round. */
	const sx = (1 - 0.18 * Math.max(0, side * gx) + 0.05 * Math.max(0, -side * gx)) * face.wide.x;
	const sy = (1 - 0.08 * Math.abs(gy)) * face.wide.x;
	const travel =
		stretch > 0.004 ? ` rotate(${f(way)}) scale(${f(1 + stretch)} ${f(1 - stretch * 0.75)}) rotate(${f(-way)})` : "";
	return `translate(${f(spec.x + gx * spec.rx * 0.3)} ${f(spec.y + gy * spec.ry * 0.24)})${travel} scale(${f(sx)} ${f(sy)})`;
}

/* Writing an attribute as it already is has the browser draw what it draws again all the same. */
function put(element: Element, name: string, value: string) {
	if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

function draw(face: Alive, now: number) {
	const b = lids(face, now);
	const pose = posed(face);
	const upper = face.upper.x + (1 - face.upper.x) * b;
	const lower = face.lower.x + Math.max(0, 0.22 - face.lower.x) * b;
	const gx = face.gx.x;
	const gy = face.gy.x;
	for (const eye of face.eyes) {
		const { spec, side } = eye;
		put(eye.g, "transform", eyePlace(face, spec, side));
		const closed = upper + lower > 0.93;
		eye.g.toggleAttribute("data-shut", closed);
		if (closed) {
			put(eye.lash, "d", closedLine(spec, b > 0.5 ? 1 : pose.shut));
			continue;
		}
		const open = opening(spec, upper, lower, face.slant.x, side);
		put(eye.clip, "d", open.d);
		put(eye.sclera, "d", open.d);
		put(eye.rim, "d", open.d);
		const ir = Math.min(spec.rx, spec.ry) * IRIS;
		const ix = gx * (spec.rx - ir) * 0.95;
		const iy =
			gy * (spec.ry - ir) * 0.9 +
			(upper > 0.2 ? (upper - 0.2) * spec.ry * 0.5 : 0) -
			(lower > 0.3 ? lower * spec.ry * 0.2 : 0);
		put(eye.ball, "transform", `translate(${f(ix)} ${f(iy)}) scale(${f(face.pupil.x)})`);
		/* In a small face a line over an open eye is only noise. */
		put(eye.lash, "d", upper > 0.08 && face.lod && open.lid.length > 1 ? `M${open.lid.join("L")}` : "");
	}
	put(face.body, "transform", bodyTransform(face));
}

function advance(face: Alive, now: number, dt: number): boolean {
	let busy = false;
	/* The eyes are stiff and overshoot a little, the body is soft and comes after. */
	for (const [s, k, c] of [
		[face.gx, 420, 27],
		[face.gy, 420, 27],
		[face.bx, 110, 13],
		[face.by, 110, 13],
		[face.upper, 380, 32],
		[face.lower, 380, 32],
		[face.wide, 300, 19],
		[face.pupil, 260, 22],
		[face.slant, 300, 30],
		[face.tilt, 130, 13],
		[face.squash, 340, 15],
	] as const)
		busy = step(s, k, c, dt) || busy;
	draw(face, now);
	return busy || face.blinking > 0;
}

function tick() {
	frame = 0;
	const now = performance.now();
	const dt = Math.min(0.034, (now - last) / 1000 || 0.016);
	last = now;
	for (const face of moving) if (!advance(face, now, dt)) moving.delete(face);
	if (moving.size) frame = requestAnimationFrame(tick);
}

function settle(face: Alive) {
	for (const key of ["gx", "gy", "bx", "by", "upper", "lower", "wide", "pupil", "slant", "tilt", "squash"] as const) {
		face[key].x = face[key].to;
		face[key].v = 0;
	}
	face.blinking = 0;
	moving.delete(face);
	draw(face, performance.now());
}

function wake(face: Alive) {
	if (still) return settle(face);
	if (!face.seen) return;
	moving.add(face);
	if (frame || document.hidden) return;
	last = performance.now();
	frame = requestAnimationFrame(tick);
}

function blink(face: Alive, now: number) {
	const twice = Math.random() < 0.16;
	face.rested = now + (face.lively ? between(1800, 5500) : between(3500, 8000));
	if (!face.small) {
		face.blinking = now;
		face.again = twice;
		wake(face);
		return;
	}
	if (!face.cover) return;
	/* Where the eyes are now, written only when it changed: at rest it never does. */
	const where = [bodyTransform(face), ...face.eyes.map((eye) => eyePlace(face, eye.spec, eye.side))];
	if (face.covered !== where.join()) {
		face.covered = where.join();
		where.forEach((transform, i) => {
			(i ? face.covers[i - 1] : face.cover)?.setAttribute("transform", transform);
		});
	}
	const shown = (offset: number, opacity: number) => ({ offset, opacity });
	face.cover.parentElement?.animate(
		twice
			? [shown(0, 1), shown(0.36, 1), shown(0.36, 0), shown(0.64, 0), shown(0.64, 1), shown(1, 1)]
			: [shown(0, 1), shown(1, 1)],
		{ duration: twice ? 360 : 130 },
	);
}

/* ---------- the one clock ---------- */
function plan(face: Alive) {
	const now = performance.now();
	const alive = !still && face.seen;
	if (!alive || (face.state !== "working" && !face.lively)) face.glanceAt = 0;
	else if (!face.glanceAt) face.glanceAt = now + between(200, 900) + (face.lively ? 1200 : 0);
	if (!alive || !face.lively) face.gestureAt = 0;
	else if (!face.gestureAt) face.gestureAt = now + between(3200, 6000);
	/* Where a face is not large the style hops it: the springs would draw it at every frame for a movement of one part in
	   a hundred. */
	if (!alive || face.state !== "waiting" || face.small) face.nodAt = 0;
	else if (!face.nodAt) face.nodAt = now + between(700, 2400);
}

/** One of those that can be seen and has not blinked for a while. */
function blinker(now: number): Alive | undefined {
	const ready = [...faces.values()].filter((face) => face.seen && face.rested <= now && eyesOpen(face));
	return ready[Math.floor(Math.random() * ready.length)];
}

/** One step of the eyes: reading at work, peeking while it waits, wandering when there is nothing to do. */
function glance(face: Alive, now: number) {
	if (face.state === "working" || face.mood === "busy") {
		const [x, y, wait] = READING[face.reading++ % READING.length] ?? [0, 0, 500];
		aim(face, x, y);
		/* Small ones read at half the pace. */
		face.glanceAt = now + wait * between(0.85, 1.25) * (face.small ? 2 : 1);
		if (y < 0 && !face.small) face.squash.v += 0.5;
		return;
	}
	if (face.held || face.pointedAt > now || face.mood === "glad") {
		face.glanceAt = now + 600;
		return;
	}
	if (face.mood === "curious") {
		/* Mostly towards where the person went, with a look back to see whether they are coming. */
		const back = face.reading++ % 2 === 1;
		aim(face, back ? 0 : between(0.7, 0.95), back ? 0 : between(-0.35, 0.1));
		face.glanceAt = now + (back ? between(500, 900) : between(1300, 2800));
		return;
	}
	const [hx, hy] = posed(face).gaze;
	const roll = Math.random();
	if (roll < 0.34) aim(face, hx, hy);
	else aim(face, between(-0.95, 0.95), between(-0.6, 0.55));
	/* Now and then two quick looks, otherwise a pause of its own length. */
	face.glanceAt = now + (roll > 0.86 ? between(260, 420) : between(900, 3800));
}

/* Small things of its own, one at a time. */
const GESTURES: ((face: Alive, now: number) => void)[] = [
	/* A little hop. */
	(face) => {
		face.by.v -= 10;
		face.squash.v += 1.5;
	},
	/* It tips its head. */
	(face, now) => {
		face.tilt.to += Math.random() < 0.5 ? -10 : 10;
		face.restAt = now + 1100;
	},
	/* A stretch. */
	(face) => {
		face.squash.v -= 2.6;
	},
	/* A shake. */
	(face) => {
		face.bx.v += Math.random() < 0.5 ? -9 : 9;
		face.squash.v += 0.8;
	},
];

function due(now: number) {
	if (blinkAt && blinkAt <= now) {
		blinkAt = 0;
		const face = watched() ? blinker(now) : undefined;
		if (face) blink(face, now);
	}
	for (const face of faces.values()) {
		if (face.wakeAt && face.wakeAt <= now) {
			/* It wakes: the eyes open and it stretches, once. */
			face.wakeAt = 0;
			take(face);
			face.squash.v -= 3.4;
			face.by.v -= 5;
			face.rested = now + 500;
			wake(face);
		}
		if (face.restAt && face.restAt <= now) {
			face.restAt = 0;
			take(face);
			wake(face);
		}
		if (face.gestureAt && face.gestureAt <= now) {
			face.gestureAt = now + between(5000, 11000);
			if (watched() && !face.mood && !face.held) {
				GESTURES[Math.floor(Math.random() * GESTURES.length)]?.(face, now);
				wake(face);
			}
		}
		if (face.glanceAt && face.glanceAt <= now) {
			glance(face, now);
			/* In a window nobody is looking at, a face with nothing to do stays where it is. */
			if (face.state !== "working" && !watched()) face.glanceAt = now + 4000;
			else wake(face);
		}
		if (face.nodAt && face.nodAt <= now) {
			/* It asks for the person: a small hop where it stands. */
			face.nodAt = now + between(2800, 4200);
			face.by.v -= 11;
			face.squash.v += 1.6;
			wake(face);
		}
	}
}

const BEAT_MS = 500;

function schedule() {
	clearTimeout(timer);
	timer = undefined;
	if (document.hidden || still) return;
	const now = performance.now();
	let next = Number.POSITIVE_INFINITY;
	/* What is timed to be seen as it is: a face waking, and the quick looks of the one in front. */
	let exact = Number.POSITIVE_INFINITY;
	let open = false;
	for (const face of faces.values()) {
		if (!face.seen) continue;
		open ||= eyesOpen(face);
		if (face.wakeAt) exact = Math.min(exact, face.wakeAt);
		for (const at of [face.glanceAt, face.nodAt, face.restAt, face.gestureAt])
			if (!at) continue;
			else if (face.lively) exact = Math.min(exact, at);
			else next = Math.min(next, at);
	}
	/* A few at a time, whatever the number: one clock for all, with long uneven pauses. */
	if (!open || !watched()) blinkAt = 0;
	else blinkAt ||= now + between(500, 2200);
	if (blinkAt) next = Math.min(next, blinkAt);
	// The rest on a shared beat, so that what falls due close together is drawn in one go and not face by face.
	next = Math.min(Math.ceil(next / BEAT_MS) * BEAT_MS, exact);
	if (next === Number.POSITIVE_INFINITY) return;
	timer = setTimeout(
		() => {
			due(performance.now() + 8);
			schedule();
		},
		Math.max(0, next - now),
	);
}

function aim(face: Alive, x: number, y: number) {
	face.gx.to = x;
	face.bx.to = x;
	face.gy.to = y;
	face.by.to = y;
	if (face.small)
		for (const s of [face.gx, face.gy, face.bx, face.by]) {
			s.x = s.to;
			s.v = 0;
		}
}

/** Nothing breathes in a window that is not in front. */
function rest() {
	const paused = document.hidden || !document.hasFocus();
	for (const root of faces.keys()) root.toggleAttribute("data-paused", paused);
	schedule();
}

/** A lively face looks at a pointer that comes near, and goes back to itself a moment after. */
let pointed: { x: number; y: number } | undefined;
function point() {
	const at = pointed;
	pointed = undefined;
	if (!at || !watched()) return;
	const now = performance.now();
	for (const face of faces.values()) {
		if (!face.lively || !face.seen || face.held || face.wakeAt || !eyesOpen(face)) continue;
		const box = face.root.getBoundingClientRect();
		const dx = at.x - (box.left + box.width / 2);
		const dy = at.y - (box.top + box.height * 0.55);
		const far = Math.hypot(dx, dy) || 1;
		if (far > NEAR) continue;
		const much = Math.min(1, far / (box.width * 1.4 + 40));
		aim(face, (dx / far) * much, (dy / far) * much * 0.9);
		face.pointedAt = now + INTEREST;
		face.glanceAt = face.pointedAt;
		wake(face);
	}
	schedule();
}

/** What the page says about motion, the window and the battery: listened to once, while there is a face. */
function listen() {
	if (listening) return;
	listening = true;
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");
	const again = () => {
		still = reduced.matches;
		cancelAnimationFrame(frame);
		frame = 0;
		for (const face of faces.values()) {
			face.glanceAt = 0;
			face.nodAt = 0;
			face.gestureAt = 0;
			face.restAt = 0;
			if (face.wakeAt) {
				face.wakeAt = 0;
				take(face);
			}
			settle(face);
			plan(face);
		}
		schedule();
	};
	still = reduced.matches;
	reduced.addEventListener("change", again);
	document.addEventListener("visibilitychange", () => {
		again();
		rest();
	});
	addEventListener("focus", rest);
	addEventListener("blur", rest);
	addEventListener(
		"pointermove",
		(event) => {
			if (!pointed) requestAnimationFrame(point);
			pointed = { x: event.clientX, y: event.clientY };
		},
		{ passive: true },
	);
	/* Only some systems say how the battery stands. */
	type Battery = EventTarget & { level: number; charging: boolean };
	const system: Navigator & { getBattery?: () => Promise<Battery> } = navigator;
	system.getBattery?.().then(
		(battery) => {
			const tell = () => {
				low = !battery.charging && battery.level <= 0.2;
				schedule();
			};
			battery.addEventListener("levelchange", tell);
			battery.addEventListener("chargingchange", tell);
			tell();
		},
		() => {},
	);
}

function watch(root: Element) {
	if (typeof IntersectionObserver === "undefined") return;
	observer ??= new IntersectionObserver((entries) => {
		for (const entry of entries) {
			const face = faces.get(entry.target);
			if (!face) continue;
			face.seen = entry.isIntersecting;
			entry.target.toggleAttribute("data-seen", face.seen);
			if (!face.seen) {
				moving.delete(face);
				face.blinking = 0;
			}
			plan(face);
			if (face.seen) wake(face);
		}
		schedule();
	});
	observer.observe(root);
}

/** Brings a face to life. Answers with the way to let it go. */
export function attach(root: Element, drawing: Drawing, lod: Detail): () => void {
	listen();
	const face = made(root, drawing, lod);
	faces.set(root, face);
	/* Born in a window that is not in front, it waits for it like the others. */
	root.toggleAttribute("data-paused", document.hidden || !document.hasFocus());
	watch(root);
	return () => {
		observer?.unobserve(root);
		faces.delete(root);
		moving.delete(face);
		if (!faces.size) schedule();
	};
}

/** What the face says. The first time it is just drawn so, and a lively one wakes; a change is one movement. */
export function show(root: Element, state: FaceState, mood?: Mood, held?: readonly [number, number]) {
	const face = faces.get(root);
	if (!face) return;
	const before = face.state;
	const mooded = face.mood;
	face.state = state;
	face.mood = mood;
	face.held = held;
	face.covered = "";
	if (before === undefined && face.lively && !still) {
		/* Shut as in sleep, and opened a moment later. */
		face.upper.to = STATES.asleep.upper;
		face.lower.to = STATES.asleep.lower;
		aim(face, ...STATES.asleep.gaze);
		settle(face);
		face.wakeAt = performance.now() + 420;
	} else if (before === undefined) {
		take(face);
		settle(face);
	} else if (!face.wakeAt) {
		face.restAt = 0;
		take(face);
		if (before !== state) {
			/* It crouches at a change, and one that finished hops. */
			face.squash.v += state === "done" || state === "waiting" ? 1.5 : 0.7;
			if (state === "done") face.by.v -= 9;
		}
		if (mooded !== mood) {
			face.reading = 0;
			face.glanceAt = 0;
			face.squash.v += mood === "sorry" ? -0.4 : 1.2;
			if (mood === "glad") face.by.v -= 16;
		}
		wake(face);
	}
	plan(face);
	schedule();
}

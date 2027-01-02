// Draws every icon of Vera from the masters beside this file (the app's on each system, the site's and the server's),
// and copies to `site/` what it takes from the rest of the repository. `node brand/render.mjs` writes all of it again;
// `node brand/render.mjs <folder>` draws the alternatives there instead, for a choice. It needs Chrome. The masters are
// the pebble of `packages/ui/src/faces`, drawn once: a mark stays as it is when the character changes.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const here = import.meta.dirname;
const root = join(here, "..");
const puppeteer = createRequire(join(root, "apps/app/package.json"))("puppeteer-core");

/* Which of the three drawings is Vera's mark. */
const MARK = "ink";

const INK = "#14171a";
const master = (name) => readFileSync(join(here, name), "utf8");
const inner = (svg) => svg.slice(svg.indexOf(">") + 1, svg.lastIndexOf("</svg>"));
/* The smaller a drawing is shown, the less it holds: as the app does. */
const pebbleFor = (px) => master(px <= 48 ? "pebble-small.svg" : px <= 128 ? "pebble-medium.svg" : "pebble.svg");

/* The pebble, `wide` units across and centred on x, y. Its drawing is 100 units square and it is 95.5 of them. */
const pebble = (px, x, y, wide) => {
	const side = Math.round((wide / 0.955) * 100) / 100;
	return `<svg x="${Math.round((x - side / 2) * 100) / 100}" y="${Math.round((y - side / 2) * 100) / 100}" width="${side}" height="${side}" viewBox="1.3 9.2 100 100">${inner(pebbleFor(px))}</svg>`;
};

const gradient = (id, from, to) =>
	`<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>`;

/* What each drawing puts on its tile, which spans x, y, t units. `ground` is its background. */
const MARKS = {
	paper: {
		ground: gradient("ground", "#ffffff", "#e4e8eb"),
		flat: "#ffffff",
		draw: (px, x, y, t, wide) => `${shadow(x, y, t, wide, 0.2)}${pebble(px, x + t / 2, y + t * 0.515, t * wide)}`,
	},
	ink: {
		ground: gradient("ground", "#2b3137", "#101214"),
		flat: INK,
		draw: (px, x, y, t, wide) => `${shadow(x, y, t, wide, 0.55)}${pebble(px, x + t / 2, y + t * 0.515, t * wide)}`,
	},
	eyes: {
		ground:
			'<radialGradient id="ground" cx="0.3" cy="0.28" r="0.95"><stop offset="0" stop-color="#ffe0a0"/><stop offset="0.52" stop-color="#ffc535"/><stop offset="1" stop-color="#cc9e3b"/></radialGradient>',
		flat: "#ffc535",
		draw: (px, x, y, t, wide) => {
			/* The eyes alone, close: they span 52.5 units around 49.25, 52.5 of the drawing. */
			const k = (t * wide) / 58;
			const art = pebbleFor(px);
			const glaze =
				px > 48
					? `<g fill="none" stroke="#fff" stroke-linecap="round" transform="translate(${x} ${y}) scale(${t / 100})"><path d="M62 87C75 85 86 76 90 63" stroke-width="4.6" opacity=".9"/><path d="M72 91C79 89 86 84 90 78" stroke-width="2.2" opacity=".8"/></g>`
					: "";
			return `<defs>${inner(art)}</defs>${glaze}<use href="#eyes" transform="translate(${x + t / 2 - 49.25 * k} ${y + t * 0.5 - 52.5 * k}) scale(${k})"/>`;
		},
	},
};

/* Where the pebble rests. */
function shadow(x, y, t, wide, strength) {
	return `<ellipse cx="${x + t / 2}" cy="${y + t * (0.515 + wide * 0.33)}" rx="${t * wide * 0.4}" ry="${t * wide * 0.05}" fill="#000" opacity="${strength}" filter="url(#soft)"/>`;
}
const SOFT =
	'<filter id="soft" x="-50%" y="-200%" width="200%" height="500%"><feGaussianBlur stdDeviation="14"/></filter>';

/* A tile with rounded corners whose curve starts gently, as the systems' own do. */
function squircle(x, y, t, r) {
	const a = r * 1.28;
	const b = a * 0.42;
	const e = x + t;
	const f = y + t;
	return `M${x + a} ${y}H${e - a}C${e - b} ${y} ${e} ${y + b} ${e} ${y + a}V${f - a}C${e} ${f - b} ${e - b} ${f} ${e - a} ${f}H${x + a}C${x + b} ${f} ${x} ${f - b} ${x} ${f - a}V${y + a}C${x} ${y + b} ${x + b} ${y} ${x + a} ${y}Z`;
}

/* How wide the pebble is on its tile: a small icon gives it more of the room. */
const wideAt = (px) => (px <= 32 ? 0.84 : px <= 64 ? 0.78 : 0.72);
const eyesWide = (px) => (px <= 32 ? 0.8 : 0.68);
const widthOf = (name, px) => (name === "eyes" ? eyesWide(px) : wideAt(px));

const document1024 = (px, body) =>
	`<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 1024 1024">${body}</svg>`;

/* A tile of this mark: `inset` from the edges, rounded by `radius`, with a shadow under it and light on its top edge
   where the system draws none of its own. */
function tile(name, px, { inset = 0, radius = 0, lifted = false, round = false, wide } = {}) {
	const mark = MARKS[name];
	const t = 1024 - inset * 2;
	const shape = round ? `<circle cx="512" cy="512" r="${t / 2}"/>` : `<path d="${squircle(inset, inset, t, radius)}"/>`;
	const drawn = shape.slice(0, -2);
	const lift =
		lifted && px > 32
			? `<filter id="lift" x="-20%" y="-20%" width="140%" height="145%"><feDropShadow dx="0" dy="12" stdDeviation="14" flood-opacity="0.3"/></filter>`
			: "";
	return document1024(
		px,
		`<defs>${mark.ground}${SOFT}${lift}<linearGradient id="rim" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="${name === "ink" ? 0.22 : 0.7}"/><stop offset="0.5" stop-color="#fff" stop-opacity="0"/></linearGradient><clipPath id="tile">${shape}</clipPath></defs>` +
			`${drawn} fill="url(#ground)"${lift ? ' filter="url(#lift)"' : ""}/>` +
			`<g clip-path="url(#tile)">${mark.draw(px, inset, inset, t, wide ?? widthOf(name, px))}</g>` +
			(radius || round ? `${drawn} fill="none" stroke="url(#rim)" stroke-width="5"/>` : ""),
	);
}

/* The shape each system wants, from the same mark. */
export const shapes = (name) => ({
	/* Apple's grid: a tile of 824 in 1024, with its own shadow. */
	mac: (px) => tile(name, px, { inset: px <= 32 ? 64 : 100, radius: px <= 32 ? 200 : 185, lifted: true }),
	/* Windows and Linux draw nothing around an icon, so the tile takes nearly all of it. */
	desktop: (px) => tile(name, px, { inset: 32, radius: 170 }),
	/* iOS and the home screen of a browser cut their own corners from a full square. */
	full: (px) => tile(name, px),
	rounded: (px) => tile(name, px, { inset: 32, radius: 170 }),
	round: (px) => tile(name, px, { inset: 32, round: true }),
});

/* Android's adaptive layers are 108 units of which a circle of 66 is always seen. The eyes alone sit nearer the
   middle, since their tile is cut by the launcher. */
const foreground = (name, px) =>
	document1024(
		px,
		`<defs>${MARKS[name].ground}${SOFT}</defs>${MARKS[name].draw(px, 0, 0, 1024, name === "eyes" ? 0.48 : 0.56)}`,
	);
/* The shape alone, for the themed icons of Android: the system gives it one colour. The eyes are holes. */
const monochrome = (name, px) => {
	const holes = '<ellipse cx="34.5" cy="54" rx="12" ry="12.5"/><ellipse cx="64" cy="51" rx="10.8" ry="11.25"/>';
	const pupils = '<circle cx="34.5" cy="54" r="5.6"/><circle cx="64" cy="51" r="5"/>';
	const eyesOnly = name === "eyes";
	const k = (1024 * (eyesOnly ? 0.48 : 0.56)) / (eyesOnly ? 58 : 95.5);
	const place = `translate(${512 - (eyesOnly ? 49.25 : 51.3) * k} ${512 - (eyesOnly ? 52.5 : 59.2) * k}) scale(${k})`;
	/* Only the transparency of this layer is read: what is cut is cut by a mask. */
	const cut = eyesOnly
		? `<g fill="#fff">${holes}</g><g fill="#000">${pupils}</g>`
		: `<rect width="100" height="100" fill="#fff"/><g fill="#000">${holes}</g><g fill="#fff">${pupils}</g>`;
	const shape = eyesOnly
		? '<rect width="100" height="100"/>'
		: '<path d="M5 66C3 48 17 31 39 27C58 23 78 29 89 43C99 56 98 74 85 83C74 91 57 92 42 91C19 90 6 82 5 66Z"/>';
	return document1024(
		px,
		`<mask id="cut" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">${cut}</mask><g transform="${place}" fill="#fff" mask="url(#cut)">${shape}</g>`,
	);
};
/* In a browser's tab the pebble stands alone: a tile would only make it smaller. */
const tab = (name, px) =>
	name === "eyes" ? tile(name, px, { radius: 200 }) : document1024(px, pebble(Math.min(px, 32), 512, 512, 1004));

/* ---------- drawing ---------- */
export async function studio() {
	const browser = await puppeteer.launch({
		executablePath: process.env.VERA_CHROME,
		channel: process.env.VERA_CHROME ? undefined : "chrome",
		args: ["--no-sandbox", "--force-color-profile=srgb"],
	});
	const page = await browser.newPage();
	return {
		async png(svg, px, { opaque = false } = {}) {
			await page.setViewport({ width: px, height: px });
			await page.setContent(`<!doctype html><style>html,body{margin:0}svg{display:block}</style>${svg}`);
			return Buffer.from(await page.screenshot({ omitBackground: !opaque }));
		},
		/* A part of a picture of the app, as WebP. */
		async part(png, [x, y, width, height]) {
			await page.setViewport({ width: 1800, height: 1200 });
			await page.setContent(
				`<!doctype html><style>html,body{margin:0}img{display:block}</style><img src="data:image/png;base64,${png.toString("base64")}">`,
			);
			return Buffer.from(await page.screenshot({ type: "webp", quality: 84, clip: { x, y, width, height } }));
		},
		close: () => browser.close(),
	};
}

/* What of each picture of the README the site shows: all of it, and for a phone the column that reads there. */
const SCREENS = {
	job: [150, 100, 990, 1080],
	today: [150, 140, 990, 690],
};

/* An .ico is a list of pictures, each a whole PNG. */
function ico(pictures) {
	const head = Buffer.alloc(6 + 16 * pictures.length);
	head.writeUInt16LE(1, 2);
	head.writeUInt16LE(pictures.length, 4);
	let at = head.length;
	for (const [i, [px, png]] of pictures.entries()) {
		const entry = 6 + 16 * i;
		head.writeUInt8(px % 256, entry);
		head.writeUInt8(px % 256, entry + 1);
		head.writeUInt16LE(1, entry + 4);
		head.writeUInt16LE(32, entry + 6);
		head.writeUInt32LE(png.length, entry + 8);
		head.writeUInt32LE(at, entry + 12);
		at += png.length;
	}
	return Buffer.concat([head, ...pictures.map(([, png]) => png)]);
}
/* An .icns is a list of named blocks, each a whole PNG. */
const ICNS = [
	["icp4", 16],
	["icp5", 32],
	["ic11", 32],
	["ic12", 64],
	["ic07", 128],
	["ic13", 256],
	["ic08", 256],
	["ic14", 512],
	["ic09", 512],
	["ic10", 1024],
];
function icns(pictures) {
	const block = (name, data) => {
		const head = Buffer.alloc(8);
		head.write(name, 0, "ascii");
		head.writeUInt32BE(data.length + 8, 4);
		return Buffer.concat([head, data]);
	};
	return block("icns", Buffer.concat(pictures.map(([name, png]) => block(name, png))));
}

/* The names `tauri android init` and `tauri ios init` copy from. */
const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const IOS = {
	"20x20@1x": 20,
	"20x20@2x": 40,
	"20x20@2x-1": 40,
	"20x20@3x": 60,
	"29x29@1x": 29,
	"29x29@2x": 58,
	"29x29@2x-1": 58,
	"29x29@3x": 87,
	"40x40@1x": 40,
	"40x40@2x": 80,
	"40x40@2x-1": 80,
	"40x40@3x": 120,
	"60x60@2x": 120,
	"60x60@3x": 180,
	"76x76@1x": 76,
	"76x76@2x": 152,
	"83.5x83.5@2x": 167,
	"512@2x": 1024,
};

const put = (path, data) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
};

/** Every icon of the mark `name`, written where each is read from. */
async function everything(name) {
	const draw = await studio();
	const shape = shapes(name);
	const icons = join(root, "apps/app/src-tauri/icons");
	const site = join(root, "site");
	const write = async (path, svg, px, options) => put(path, await draw.png(svg, px, options));
	const many = async (sizes, of) => {
		const made = [];
		for (const px of sizes) made.push([px, await draw.png(of(px), px)]);
		return made;
	};

	const mac = [];
	for (const [type, px] of ICNS) mac.push([type, await draw.png(shape.mac(px), px)]);
	put(join(icons, "icon.icns"), icns(mac));
	put(join(icons, "icon.ico"), ico(await many([16, 24, 32, 48, 64, 256], shape.desktop)));
	for (const [file, px] of [
		["32x32.png", 32],
		["128x128.png", 128],
		["128x128@2x.png", 256],
		["icon.png", 512],
	])
		await write(join(icons, file), shape.desktop(px), px);
	for (const [file, px] of Object.entries(IOS))
		await write(join(icons, "ios", `AppIcon-${file}.png`), shape.full(px), px, { opaque: true });

	const android = join(icons, "android");
	for (const [density, scale] of Object.entries(DENSITIES)) {
		const at = join(android, `mipmap-${density}`);
		await write(join(at, "ic_launcher.png"), shape.rounded(48 * scale), 48 * scale);
		await write(join(at, "ic_launcher_round.png"), shape.round(48 * scale), 48 * scale);
		await write(join(at, "ic_launcher_foreground.png"), foreground(name, 108 * scale), 108 * scale);
		await write(join(at, "ic_launcher_monochrome.png"), monochrome(name, 108 * scale), 108 * scale);
	}
	put(
		join(android, "mipmap-anydpi-v26/ic_launcher.xml"),
		`<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
  <background android:drawable="@color/ic_launcher_background"/>
  <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>
</adaptive-icon>
`,
	);
	put(
		join(android, "values/ic_launcher_background.xml"),
		`<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">${MARKS[name].flat}</color>
</resources>
`,
	);

	/* The site, and the tab of the server's pages. */
	put(join(site, "favicon.ico"), ico(await many([16, 32, 48], (px) => tab(name, px))));
	const favicon = tab(name, 64).replace(/ width="64" height="64"/, "");
	put(join(site, "favicon.svg"), `${favicon}\n`);
	put(join(root, "crates/server/assets/icon.svg"), `${favicon}\n`);
	await write(join(site, "apple-touch-icon.png"), shape.full(180), 180, { opaque: true });
	/* What Google's consent screen takes: a square of 120, plain background, no words. */
	await write(join(here, "consent-120.png"), shape.full(120), 120, { opaque: true });
	for (const [screen, column] of Object.entries(SCREENS)) {
		for (const theme of ["light", "dark"]) {
			/* Each page of the site shows the screens in its own language. */
			for (const name of [`${screen}-${theme}`, `${screen}-${theme}-it`]) {
				const picture = readFileSync(join(root, `docs/images/${name}.png`));
				put(join(site, `screens/${name}.webp`), await draw.part(picture, [0, 0, 1800, 1200]));
				put(join(site, `screens/${name}-phone.webp`), await draw.part(picture, column));
			}
		}
	}
	await draw.close();

	copyFileSync(
		join(root, "third_party/instrument-sans/instrument-sans-latin-wght-normal.woff2"),
		join(site, "fonts/instrument-sans-latin.woff2"),
	);
	copyFileSync(join(root, "third_party/instrument-sans/LICENSE"), join(site, "fonts/LICENSE"));
	/* The one who greets on the page is the one of the server's pages, which a test keeps like the app's. */
	copyFileSync(join(root, "crates/server/assets/greeter.js"), join(site, "greeter.js"));
	const greeter = readFileSync(join(root, "crates/server/assets/greeter.svg"), "utf8").trim();
	const page = join(site, "index.html");
	put(
		page,
		readFileSync(page, "utf8").replace(
			/(<!-- greeter -->)[\s\S]*?(\n\t*<!-- \/greeter -->)/,
			(_, open, close) => `${open}\n\t\t\t\t\t${greeter}${close}`,
		),
	);
}

/** Each alternative at the sizes a choice is made on. */
async function alternatives(folder) {
	const draw = await studio();
	for (const name of Object.keys(MARKS)) {
		const shape = shapes(name);
		for (const [of, px] of [
			["mac", 1024],
			["mac", 128],
			["mac", 32],
			["mac", 16],
			["full", 1024],
			["full", 120],
			["rounded", 192],
			["round", 192],
		])
			put(join(folder, `${name}-${of}-${px}.png`), await draw.png(shape[of](px), px));
		for (const px of [16, 32, 64]) put(join(folder, `${name}-tab-${px}.png`), await draw.png(tab(name, px), px));
		put(join(folder, `${name}-foreground-432.png`), await draw.png(foreground(name, 432), 432));
		put(join(folder, `${name}-monochrome-432.png`), await draw.png(monochrome(name, 432), 432));
	}
	await draw.close();
}

if (process.argv[2]) await alternatives(process.argv[2]);
else {
	mkdirSync(join(root, "site/fonts"), { recursive: true });
	await everything(MARK);
}

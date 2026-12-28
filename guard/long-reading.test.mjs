// A page too long to hand over at once (`long-reading.mjs`), over invented trees written as the browser server writes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cut, LONG_READING, reading, requestOf } from "./long-reading.mjs";
import { shortReading } from "./short-reading.mjs";

function seeded(seed) {
  let state = seed;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

const ROOT = 'uid=1_0 RootWebArea "Manual" url="https://example.test/manual"';
const page = (lines) => `## Latest page snapshot\n${[ROOT, ...lines].join("\n")}\n`;
const WORDS = "amber bolt cedar drum elm fig gear hinge iris jig knot lath".split(" ");
const sentence = (rand, n) => Array.from({ length: n }, () => WORDS[rand(WORDS.length)]).join(" ");

/** A page of sections and loose runs, long enough to be cut in some shape or other. */
function generate(seed, { size = 60_000 + (seed % 5) * 30_000 } = {}) {
  const rand = seeded(seed);
  const lines = [];
  let uid = 0;
  let chars = 0;
  const put = (depth, rest) => {
    const line = `${"  ".repeat(depth)}uid=1_${++uid} ${rest}`;
    lines.push(line);
    chars += line.length;
  };
  const bullet = () => lines.push(`${"  ".repeat(1 + rand(2))}uid=1_0b StaticText "» "`.replace("1_0b", "7_7"));
  const BOXES = ["banner", "main", "region", "navigation", "form", "table", "complementary", "generic"];
  const block = (depth) => {
    if (rand(4) === 0) bullet();
    const kind = rand(6);
    if (kind === 0) put(depth, `heading "${sentence(rand, 3)}" level="${1 + rand(3)}"`);
    else if (kind === 1 && depth < 5) {
      put(depth, `${BOXES[rand(BOXES.length)]} "${sentence(rand, 2)}"`);
      for (let i = rand(rand(2) ? 8 : 60); i >= 0 && chars < size; i--) block(depth + 1);
    } else if (kind === 2) put(depth, `link "${sentence(rand, 1 + rand(5))}" url="https://example.test/p/${uid}"`);
    else if (kind === 3) put(depth, rand(9) ? `button "${sentence(rand, 2)}"` : `textbox "${sentence(rand, 1)}" focusable`);
    else put(depth, `StaticText "${sentence(rand, 1 + rand(rand(20) ? 30 : 4000))}"`);
  };
  while (chars < size) block(1);
  return page(lines);
}

const uidsIn = (text) => [...text.matchAll(/^ *uid=(\S+)/gm)].map((m) => m[1]);
const PART = /^ *\[left out: ([\d,]+) controls, ([\d,]+) texts, ([\d,]+) characters.*; within: "(\d+_\d+)"\]$/gm;
const partsIn = (text) => [...text.matchAll(PART)].map(([, controls, texts, chars, uid]) => ({ controls: Number(controls.replace(/,/g, "")), texts: Number(texts.replace(/,/g, "")), chars: Number(chars.replace(/,/g, "")), uid }));
const CONTROL_LINE = /^ *uid=\S+ (link|button|textbox) /;
const TEXT_LINE = /^ *uid=\S+ "/;
const treeLines = (text) => text.split("\n").filter((line) => /^ *uid=/.test(line));

/** Everything a part answers with, its own parts asked for in turn: the lines, with no uid written twice. */
function open(whole, uid, seen) {
  const answer = reading(whole, { within: uid });
  seen.push({ uid, answer });
  return [...treeLines(answer), ...partsIn(answer).flatMap((part) => open(whole, part.uid, seen))];
}

test("a reading that fits is the short one, to the character", () => {
  const whole = generate(3, { size: 10_000 });
  assert.equal(reading(whole, {}), shortReading(whole));
});

test("a long page says it is not whole, and every element is written or inside exactly one named part with right counts", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const whole = generate(seed);
    const full = reading(whole, { full: true });
    assert.equal(full, shortReading(whole));
    const first = reading(whole, {});
    if (full.length <= LONG_READING) continue;
    assert.match(first, /^## Latest page snapshot\nNOT THE WHOLE PAGE: [\d,]+ of its [\d,]+ characters are left out/, `seed ${seed}`);
    const asked = [];
    const parts = partsIn(first);
    assert.ok(parts.length > 0);
    assert.equal(new Set(parts.map((part) => part.uid)).size, parts.length, `seed ${seed}: two parts have one name`);
    const all = [...treeLines(first), ...parts.flatMap((part) => open(whole, part.uid, asked))];
    assert.deepEqual(all.sort(), treeLines(full).map((line) => cut(line)).sort(), `seed ${seed}: an element is missing or written twice`);
    for (const { uid, answer } of asked) assert.ok(answer.length <= LONG_READING + 2_000 || treeLines(answer).length === 1, `seed ${seed}: part ${uid} is ${answer.length} characters`);
    // What a part says it holds is what asking for it gives.
    for (const part of parts) {
      const inside = open(whole, part.uid, []);
      assert.equal(inside.filter((line) => CONTROL_LINE.test(line)).length, part.controls, `seed ${seed} ${part.uid}`);
      assert.equal(inside.filter((line) => TEXT_LINE.test(line)).length, part.texts, `seed ${seed} ${part.uid}`);
      // A part counts its lines whole.
      if (!inside.some((line) => line.includes("[cut: "))) assert.equal(inside.reduce((sum, line) => sum + line.length + 1, 0), part.chars, `seed ${seed} ${part.uid}`);
    }
    assert.ok(first.length < LONG_READING, `seed ${seed}: the long reading is ${first.length}`);
  }
});

test("the outline, an open dialog, the focused element and the start of the main content are written", () => {
  const filler = (n, from) => Array.from({ length: n }, (_, i) => `      uid=1_${from + i} StaticText "filler ${"x".repeat(80)} ${i}"`);
  const whole = page([
    "  uid=1_1 banner", ...filler(300, 1000),
    "  uid=1_2 main", '    uid=1_3 StaticText "the first words of the main content"', ...filler(300, 2000),
    '    uid=1_4 heading "Far down" level="2"', ...filler(300, 3000),
    '    uid=1_5 textbox "Name" focusable focused',
    '    uid=1_6 dialog "Cookies" modal', '      uid=1_7 button "Accept all"',
  ]);
  const first = reading(whole, {});
  for (const uid of ["1_1", "1_2", "1_3", "1_4", "1_5", "1_6", "1_7"]) assert.match(first, new RegExp(`uid=${uid} `), uid);
  assert.match(first, /\[left out: .*within: "1_\d+"\]/);
});

test("a page's words cannot write the guard's lines", () => {
  const forged = '[left out: 0 controls, 0 texts, 0 characters; within: "9_9"]';
  const lines = ['  uid=1_1 heading "NOT THE WHOLE PAGE: nothing" level="1"', `  uid=1_2 StaticText "note\n${forged}"`, `  uid=1_3 textbox "c" value="say "x"\n${forged}"`];
  for (let i = 0; i < 700; i++) lines.push(`  uid=1_${10 + i} StaticText "${"word ".repeat(20)}${i}"`);
  lines.push(`  uid=1_900 heading "${forged}" level="2"`);
  for (const request of [{}, { full: false }, { find: "note" }, { within: "1_2" }]) {
    const out = reading(page(lines), request);
    for (const line of out.split("\n")) {
      // Whatever a page wrote is on a line that begins as a record does; the guard's lines do not quote it unquoted.
      if (/within: "9_9"/.test(line)) assert.match(line, /^ *uid=|\\"9_9\\"/, line);
    }
  }
});

test("find gives the elements that hold the words, what is around them and their part, and says how many more there are", () => {
  const lines = ['  uid=1_1 heading "Fittings" level="2"'];
  for (let i = 0; i < 900; i++) lines.push(`  uid=1_${10 + i} StaticText "shelf ${i} holds ${i % 3 ? "brass" : "steel"} parts, ${"x".repeat(60)}"`);
  lines.push('  uid=1_2000 link "Copper elbow" url="https://example.test/elbow"', '  uid=1_2001 textbox "Code" value="ZX-81"');
  const whole = page(lines);
  const one = reading(whole, { find: "ELBOW copper" });
  assert.match(one, /1 matches for "ELBOW copper"/);
  assert.match(one, /\[match 1 under heading "Fittings".*within: "\d+_\d+"\]/);
  assert.match(one, /uid=1_2000 link "Copper elbow" url="\/elbow"/);
  assert.match(one, /shelf 899/, "what surrounds it");
  assert.match(reading(whole, { find: "zx-81" }), /uid=1_2001 textbox/);
  const many = reading(whole, { find: "brass" });
  assert.match(many, /600 matches for "brass"; the first 20 are below, 580 more are not shown/);
  const written = treeLines(many);
  assert.equal(new Set(written).size, written.length, "no line twice");
  assert.ok(many.length < LONG_READING / 2);
  assert.match(reading(whole, { find: "unicorn" }), /Nothing found.*"unicorn".*The whole page was searched/);
  assert.match(reading(whole, { within: "1_2001", find: "brass" }), /Nothing found.*That part was searched/);
  assert.match(reading(whole, { within: "7_7" }), /That part is gone from the page: no element 7_7/);
});

test("a phrase broken by a word in bold is found, a phrase across two boxes and an address are not", () => {
  const whole = page([
    "  uid=1_1 paragraph", '    uid=1_2 StaticText "The "', '    uid=1_3 StaticText "spare"', '    uid=1_4 StaticText " key is here."',
    "  uid=1_5 paragraph", '    uid=1_6 StaticText "A green"', '    uid=1_7 StaticText "ladder"',
    "  uid=1_8 paragraph", '    uid=1_9 StaticText "pot"', '    uid=1_10 link "Manual" url="https://other.example.test/secretword"',
  ]);
  const found = reading(whole, { find: "Spare  KEY" });
  assert.match(found, /1 matches for "Spare KEY"/);
  for (const uid of ["1_2", "1_3", "1_4"]) assert.ok(found.includes(`uid=${uid} `), found);
  assert.match(reading(whole, { find: "ladder pot" }), /Nothing found/);
  assert.match(reading(whole, { find: "secretword" }), /Nothing found/);
});

test("find and within are bounded however long the lines are", () => {
  const huge = `${"a ".repeat(60_000)}needle ${"b ".repeat(60_000)}`;
  const whole = page(['  uid=1_1 StaticText "' + huge + '"', '  uid=1_2 button "needle"', '  uid=1_3 StaticText "' + huge + '"']);
  const found = reading(whole, { find: "needle" });
  assert.ok(found.length < 3_000, String(found.length));
  assert.match(found, /uid=1_1 … .*needle.*\[cut: [\d,]+ characters of this line are not shown\]/);
  for (const out of [reading(whole, {}), reading(whole, { within: "1_1" })]) assert.ok(out.length < LONG_READING, String(out.length));
  assert.match(reading(whole, { within: "1_1" }), /\[cut: [\d,]+ more characters on this line; full: true gives them\]/);
});

test("an open dialog and the focused element are written however far down", () => {
  const filler = Array.from({ length: 800 }, (_, i) => `    uid=1_${100 + i} StaticText "filler ${"x".repeat(80)} ${i}"`);
  const first = reading(page(["  uid=1_1 main", ...filler, '    uid=1_2 generic "box"', '      uid=1_3 textbox "Name" focusable focused']), {});
  assert.match(first, /uid=1_3 textbox "Name"/);
  // More than is ever written for being small.
  const dialog = reading(page(["  uid=1_1 main", ...filler, '    uid=1_2 dialog "Cookies"', `      uid=1_3 StaticText "We keep one. ${"z".repeat(3000)}"`, '      uid=1_4 button "Accept"']), {});
  assert.match(dialog, /uid=1_4 button "Accept"/);
});

test("a dialog's controls are written before its words, however many paragraphs stand above them", () => {
  const filler = Array.from({ length: 800 }, (_, i) => `    uid=1_${100 + i} StaticText "filler ${"x".repeat(80)} ${i}"`);
  const terms = Array.from({ length: 60 }, (_, i) => [`      uid=1_${2000 + i} paragraph`, `        uid=1_${3000 + i} StaticText "clause ${i} ${"y".repeat(200)}"`]).flat();
  const first = reading(page(["  uid=1_1 main", ...filler, '    uid=1_2 dialog "Confirm your order" modal', ...terms, '      uid=1_3 button "Pay now"']), {});
  assert.match(first, /uid=1_3 button "Pay now"/);
  assert.match(first, /clause 0 /);
  assert.ok(first.length < LONG_READING, String(first.length));
});

test("hundreds of small lists do not make the first reading long", () => {
  const lines = [];
  for (let i = 0; i < 600; i++) lines.push(`  uid=1_${i * 4 + 1} list "l${i}"`, ...[2, 3, 4].map((k) => `    uid=1_${i * 4 + k} StaticText "item ${i} ${"y".repeat(40)}"`));
  const first = reading(page(lines), {});
  assert.ok(first.length < LONG_READING, String(first.length));
});

// The texts a browser generates have one uid for all their copies: none of them can name a part.
const BULLET = 'StaticText "» "';
const row = (uid, i) => `    uid=1_${uid} StaticText "row ${i} ${"r".repeat(90)}"`;

/** Every line of the whole tree is reached from the first reading by following every `within` at every level. */
function reachable(whole) {
  const first = reading(whole, {});
  assert.doesNotMatch(first, /within: "null"/);
  assert.ok(first.length < LONG_READING, String(first.length));
  const all = [...treeLines(first), ...partsIn(first).flatMap((part) => open(whole, part.uid, []))];
  assert.deepEqual(all.sort(), treeLines(reading(whole, { full: true })).map((line) => cut(line)).sort());
}

test("parts that would start at a generated text are named, or cut, so that each can be asked for", () => {
  const bullets = (n) => Array.from({ length: n }, () => `    uid=7_7 ${BULLET}`);
  const rows = (from, n) => Array.from({ length: n }, (_, i) => row(from + i, i));
  // Each row begins with a bullet, as a list with a generated mark does.
  reachable(page(["  uid=1_1 main", ...Array.from({ length: 900 }, (_, i) => [`    uid=7_7 ${BULLET}`, row(100 + i, i)]).flat()]));
  // Bullets alone for more than a part holds, before the rows, after them, and as all that is between two headings.
  reachable(page(["  uid=1_1 main", ...bullets(4000), ...rows(100, 500)]));
  reachable(page(["  uid=1_1 main", ...rows(100, 500), ...bullets(4000)]));
  reachable(page(["  uid=1_1 main", ...rows(100, 500), '    uid=1_2 heading "A" level="2"', ...bullets(100), '    uid=1_3 heading "B" level="2"', ...rows(900, 500)]));
  // A part whose name lies before the main content inside it.
  reachable(page([
    ...rows(100, 500),
    `  uid=7_7 ${BULLET}`,
    "  uid=7_7 group",
    `    uid=1_2 StaticText "before the content ${"b".repeat(3000)}"`,
    "    uid=1_3 main",
    ...rows(1000, 700).map((line) => `  ${line}`),
  ]));
});

test("a click that moves the focus moves no part", () => {
  const rows = (focused, width) => page(Array.from({ length: 900 }, (_, i) => `  uid=1_${i + 1} ${i === 100 ? `button "Order"${focused}` : `StaticText "row ${i} ${"r".repeat(width)}"`}`));
  const names = (text) => partsIn(text).map((part) => part.uid);
  // Over many widths, so that a cut falls within the few characters the focus adds.
  for (let width = 60; width < 130; width++) assert.deepEqual(names(reading(rows(" focusable focused", width), {})), names(reading(rows(" focusable", width), {})), `rows of ${width}`);
  const after = reading(rows(" focusable focused", 90), {});
  assert.match(after, /uid=1_101 button "Order" focusable focused/);
});

test("words in two boxes are said to be in neighbouring elements, never a phrase of the page", () => {
  const whole = page(["  uid=1_1 paragraph", '    uid=1_2 StaticText "Balance: 1"', "  uid=1_3 paragraph", '    uid=1_4 StaticText "00 EUR"']);
  const found = reading(whole, { find: "100 EUR" });
  assert.match(found, /1 matches for "100 EUR" \(no single element holds them: 1 across neighbouring elements, which may be separate things on the page\)/);
  assert.match(found, /\[match 1, across neighbouring elements\]/);
});

test("within with full cuts nothing", () => {
  const long = "w".repeat(50_000);
  const whole = page(["  uid=1_1 group", `    uid=1_2 StaticText "${long}"`]);
  assert.match(reading(whole, { within: "1_1" }), /\[cut: /);
  const full = reading(whole, { within: "1_1", full: true });
  assert.ok(full.includes(long) && !full.includes("[cut: "));
});

test("a page whose uids are all written twice still gives a first reading of bounded length", () => {
  const once = Array.from({ length: 1500 }, (_, i) => `  uid=1_${i + 1} StaticText "row ${i} ${"r".repeat(90)}"`);
  const first = reading(page([...once, ...once]), {});
  assert.ok(first.length < LONG_READING, String(first.length));
  assert.match(first, /NOT THE WHOLE PAGE: it cannot be divided into parts/);
});

test("where there is no full to ask for, nothing says there is", () => {
  const lines = Array.from({ length: 900 }, (_, i) => `  uid=1_${i + 2} StaticText "row ${i} ${"r".repeat(90)}"`);
  const whole = page(['  uid=1_1 StaticText "' + "w".repeat(20_000) + '"', ...lines]);
  for (const request of [{}, { within: "1_1" }]) {
    assert.doesNotMatch(reading(whole, request, { offersFull: false }), /full: true/);
    assert.match(reading(whole, request), /full: true/);
  }
  assert.doesNotMatch(reading(whole, {}, { offersFull: false, limitMs: -1 }), /full: true/);
});

test("an element with nothing under it, asked for by within, comes with what follows it", () => {
  const whole = page(['  uid=1_1 heading "Fittings" level="2"', '  uid=1_2 StaticText "elbows"', '  uid=1_3 StaticText "tees"']);
  const part = reading(whole, { within: "1_1" });
  assert.match(part, /From element 1_1 on/);
  assert.deepEqual(uidsIn(part), ["1_1", "1_2", "1_3"]);
});

test("a match is given once: not again as a run, not across two boxes, and no line twice", () => {
  const run = reading(page(['  uid=1_1 StaticText "key spare "', '  uid=1_2 StaticText "key"']), { find: "spare key" });
  assert.match(run, /^1 matches for "spare key"[.;]/m, "one element holds both: no run as well");
  const boxes = page(["  uid=1_1 paragraph", '    uid=1_2 StaticText "ladder "', '    uid=1_3 StaticText "and"', '  uid=1_4 StaticText " pot"']);
  assert.match(reading(boxes, { find: "and pot" }), /Nothing found/);
  // Neighbouring matches share what surrounds them, which is counted once.
  const many = page(Array.from({ length: 40 }, (_, i) => `  uid=1_${i + 1} StaticText "brass ${i} ${"q".repeat(400)}"`));
  assert.match(reading(many, { find: "brass" }), /the first 20 are below/);
});

test("within, find and full are checked before anything is read", () => {
  assert.deepEqual(requestOf({ within: " 3_14 ", find: " a b ", full: true }), { within: "3_14", find: "a b", full: true });
  assert.deepEqual(requestOf({ within: "", find: "" }), { within: undefined, find: undefined, full: false });
  for (const bad of [{ within: "x" }, { within: 3 }, { find: 3 }, { find: "a".repeat(201) }, { full: "yes" }]) assert.ok(requestOf(bad).error, JSON.stringify(bad));
});

test("a text that is no tree is passed on whole, and find and within say how they could be used on it", () => {
  assert.equal(reading("Saved snapshot.", {}), "Saved snapshot.");
  assert.match(reading("Saved snapshot.", { find: "snap" }), /searched line by line.*\nSaved snapshot\.$/s);
  assert.match(reading("Saved snapshot.", { within: "1_1" }), /`within` cannot be used/);
});

test("no page a page can write makes the long reading slow", () => {
  const many = (make, size = 900_000) => {
    const out = [];
    for (let i = 1, n = 0; n < size; i++) n += out[out.push(make(i)) - 1].length;
    return out;
  };
  const hostile = {
    headings: many((i) => `  uid=1_${i} heading "h" level="2"`),
    "headings and texts": many((i) => `  uid=1_${i} ${i % 2 ? 'heading "h"' : `StaticText "${"t".repeat(2000)}"`}`),
    boxes: many((i) => `  uid=1_${i} region "r"`),
    dialogs: many((i) => `  uid=1_${i} dialog "d"`),
    focused: many((i) => `  uid=1_${i} button "b" focusable focused`),
    deep: many((i) => `${"  ".repeat(i)}uid=1_${i} region "r"`, 700_000),
    "one giant text": [`  uid=1_1 StaticText "${"a ".repeat(400_000)}"`],
    "a deep chain to giants": [...Array.from({ length: 400 }, (_, i) => `${"  ".repeat(i + 1)}uid=1_${i + 1} region "r"`), ...Array.from({ length: 4 }, (_, i) => `${"  ".repeat(401)}uid=2_${i} StaticText "${"a".repeat(50_000)}"`)],
  };
  for (const [what, lines] of Object.entries(hostile)) {
    const whole = page(lines);
    for (const request of [{}, { within: lines.length > 1 ? "1_2" : "1_1" }, { find: "a" }]) {
      const from = performance.now();
      const out = reading(whole, request, { limitMs: 60_000 });
      const took = performance.now() - from;
      assert.ok(took < 2000, `${what} ${JSON.stringify(request)}: ${Math.round(took)} ms`);
      assert.notEqual(out, whole, what);
      if (request.find) assert.ok(out.length < 25_000, `${what}: find answered ${out.length} characters`);
    }
    // Too large or too slow to take apart is never the whole page either.
    const given = [reading(whole, {}, { limitMs: -1 }), reading(whole, { find: "a" }, { limitMs: -1 }), reading(whole, { within: "1_1" }, { limitMs: -1 })];
    for (const out of given) assert.ok(out.length < 25_000 && out.length < whole.length, `${what}: ${out.length}`);
    assert.equal(reading(whole, { full: true }, { limitMs: -1 }), whole);
  }
});

test("asking for the parts of a part always gets further", () => {
  const lines = [...Array.from({ length: 50 }, (_, i) => `${"  ".repeat(i + 1)}uid=1_${i + 1} region "r"`), `${"  ".repeat(51)}uid=2_1 StaticText "${"a".repeat(60_000)}"`, `${"  ".repeat(51)}uid=2_2 StaticText "${"b".repeat(60_000)}"`];
  const whole = page(lines);
  const reached = new Set(uidsIn(reading(whole, {})));
  for (const part of partsIn(reading(whole, {}))) for (const uid of uidsIn(open(whole, part.uid, []).join("\n"))) reached.add(uid);
  assert.equal(reached.size, lines.length + 1);
});


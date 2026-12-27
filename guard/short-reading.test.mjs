// The reading the model gets (`short-reading.mjs`) over invented trees written as the browser server writes them: what goes,
// what stays, and, over generated trees, that no control, uid or word is lost and none is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shortReading } from "./short-reading.mjs";

const SITE = "https://shop.example.test";
const ROOT = `uid=1_0 RootWebArea "Depot stock" url="${SITE}/depot?tab=2"`;
const page = (...lines) => `## Latest page snapshot\n${[ROOT, ...lines].join("\n")}\n`;
/** The tree lines under the page's own in a shortened reading. */
const under = (...tree) => shortReading(page(...tree)).split("\n").filter((line) => line.startsWith(" "));

test("a text already in the name of what holds it is said once, and the controls keep their line", () => {
  assert.deepEqual(
    under(
      "  uid=1_1 table \"Stock\"",
      "    uid=1_2 row \"HD-1 Flag\"",
      "      uid=1_3 cell \"HD-1\"",
      "        uid=1_4 link \"HD-1\" url=\"https://shop.example.test/items/1\"",
      "          uid=1_5 StaticText \"HD-1\"",
      "      uid=1_6 cell \"Flag\"",
      "        uid=1_7 button \"Flag\" focusable focused",
      "          uid=1_8 StaticText \"Flag\"",
      "      uid=1_9 cell",
    ),
    [
      " uid=1_1 table \"Stock\"",
      "  uid=1_2 row \"HD-1 Flag\"",
      "   uid=1_3 cell \"HD-1\"",
      "    uid=1_4 link \"HD-1\" url=\"/items/1\"",
      "   uid=1_6 cell \"Flag\"",
      "    uid=1_7 button \"Flag\" focusable focused",
      "   uid=1_9 cell",
    ],
  );
});

test("a repetition is left out only as often and in the order the name has it, and only as whole words", () => {
  assert.deepEqual(
    under(
      "  uid=1_1 cell \"10 boxes 5\"",
      "    uid=1_2 StaticText \"1\"",
      "    uid=1_3 StaticText \"5\"",
      "    uid=1_4 StaticText \"10\"",
      "    uid=1_5 StaticText \"5\"",
    ),
    [" uid=1_1 cell \"10 boxes 5\"", "  uid=1_2 \"1\"", "  uid=1_4 \"10\"", "  uid=1_5 \"5\""],
  );
});

test("the page's title and a container's label take nothing from inside them", () => {
  assert.deepEqual(under("  uid=1_1 region \"Depot\"", "    uid=1_2 StaticText \"Depot\"", "  uid=1_3 StaticText \"stock\""), [
    " uid=1_1 region \"Depot\"",
    "  uid=1_2 \"Depot\"",
    " uid=1_3 \"stock\"",
  ]);
});

test("boxes with no name and no state go, and what they held stands where they stood", () => {
  assert.deepEqual(
    under(
      "  uid=1_1 generic",
      "    uid=1_2 ignored",
      "      uid=1_3 paragraph",
      "        uid=1_4 StaticText \"One line\"",
      "        uid=1_5 LineBreak \"\n\"",
      "    uid=1_6 generic focusable",
      "    uid=1_7 generic",
      "    uid=1_8 image url=\"https://shop.example.test/dot.png\"",
      "    uid=1_9 paragraph",
      "      uid=1_10 StaticText \"Read\"",
      "      uid=1_11 link \"the rules\" url=\"https://shop.example.test/rules\"",
    ),
    [
      " uid=1_4 \"One line\"",
      " uid=1_6 generic focusable",
      " uid=1_9 paragraph",
      "  uid=1_10 \"Read\"",
      "  uid=1_11 link \"the rules\" url=\"/rules\"",
    ],
  );
});

test("lists, dialogs, headings with their level and unnamed controls stay", () => {
  const tree = [
    "  uid=1_1 heading \"Shop\" level=\"2\"",
    "  uid=1_2 list",
    "    uid=1_3 listitem level=\"1\"",
    "      uid=1_4 textbox required",
    "  uid=1_5 dialog \"Booking\" modal",
    "    uid=1_6 button",
  ];
  assert.deepEqual(under(...tree), [" uid=1_1 heading \"Shop\" level=\"2\"", " uid=1_2 list", "  uid=1_3 listitem level=\"1\"", "   uid=1_4 textbox required", " uid=1_5 dialog \"Booking\" modal", "  uid=1_6 button"]);
});

test("a name over several lines is one name, with its quotes and brackets", () => {
  assert.deepEqual(
    under(
      "  uid=1_1 button \"Say \"hi\"\n  to [all] (now)\" focusable",
      "    uid=1_2 StaticText \"Say \"hi\"\"",
      "    uid=1_3 StaticText \"to [all]\n(now)\"",
      "  uid=1_4 StaticText \"a \"quoted\" word\"",
    ),
    [" uid=1_1 button \"Say \"hi\" to [all] (now)\" focusable", " uid=1_4 \"a \"quoted\" word\""],
  );
});

test("the lines of a value are written as such, on one line", () => {
  assert.deepEqual(under("  uid=1_1 textbox \"Note\" multiline value=\"first\nsecond\""), [" uid=1_1 textbox \"Note\" multiline value=\"first\\nsecond\""]);
});

test("a record whose quotes cannot be told from its attributes is the server's own", () => {
  const record = "uid=1_1 textbox \"Code\" value=\"say \"x\"\nand go\"";
  assert.ok(shortReading(page(`  ${record}`, "  uid=1_2 generic")).includes(`\n ${record}\n`));
});

test("an address of the page's own site is written from its path, and another stays whole", () => {
  const short = shortReading(page(
    `  uid=1_1 link "a" url="${SITE}/a/b?q=1#c"`,
    `  uid=1_2 link "b" url="${SITE}/depot?tab=2#s3"`,
    "  uid=1_3 link \"c\" url=\"https://other.example.test/x\"",
    "  uid=1_4 link \"d\" url=\"https://shop.example.test.other.test/x\"",
    "  uid=1_5 link \"e\" url=\"mailto:a@example.test\"",
  ));
  assert.deepEqual(short.match(/url="[^"]*"/g), [
    `url="${SITE}/depot?tab=2"`,
    "url=\"/a/b?q=1#c\"",
    "url=\"#s3\"",
    "url=\"https://other.example.test/x\"",
    "url=\"https://shop.example.test.other.test/x\"",
    "url=\"mailto:a@example.test\"",
  ]);
  assert.match(short, /take_snapshot with verbose: true gives every address whole/);
});

test("what is cut from an address is marked, so that it never looks whole", () => {
  const long = `https://other.example.test/${"p".repeat(400)}`;
  const short = shortReading(page(
    "  uid=1_1 link \"a\" url=\"https://other.example.test/x?utm_source=n&id=4&fbclid=abc#top\"",
    `  uid=1_2 link "b" url="${long}"`,
    `  uid=1_3 link "c" url="data:text/plain;base64,${"A".repeat(200)}"`,
  ));
  assert.deepEqual(short.match(/url="[^"]*"/g).slice(1), [
    "url=\"https://other.example.test/x?id=4&…#top\"",
    `url="${long.slice(0, 200)}…"`,
    `url="${`data:text/plain;base64,${"A".repeat(200)}`.slice(0, 40)}…"`,
  ]);
});

test("nothing is said about addresses where all of them are whole", () => {
  assert.doesNotMatch(shortReading(`## Latest page snapshot\nuid=1_0 RootWebArea "Page"\n  uid=1_1 link "a" url="https://other.example.test/x"\n`), /verbose/);
});

test("what comes before and after the tree is the server's own", () => {
  const text = `Successfully clicked on the element\n## Latest page snapshot\n${ROOT}\n  uid=1_1 generic\n## Console messages\nuid=9_9 generic\n\ntwo`;
  assert.equal(shortReading(text), `Successfully clicked on the element\n## Latest page snapshot\n${ROOT}\n## Console messages\nuid=9_9 generic\n\ntwo`);
});

test("a text with no tree, and one that cannot be read, is returned as it is", () => {
  for (const text of ["", "Saved snapshot to x.txt.", "## Latest page snapshot\nsomething else\nuid=1_0 generic"]) assert.equal(shortReading(text), text);
  const broken = { toString: () => { throw new Error("no"); } };
  assert.equal(shortReading(broken), broken);
});

// ---- Generated trees ----

function seeded(seed) {
  let state = seed;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

const CONTROLS = ["link", "button", "textbox", "checkbox", "combobox", "option", "radio", "tab", "menuitem", "searchbox", "switch", "slider"];
const BOXES = ["generic", "ignored", "paragraph", "cell", "row", "table", "list", "listitem", "heading", "region", "dialog", "image", "LineBreak", "StaticText", "StaticText", "StaticText"];
const WORDS = ["a", "1", "10", "Flag", "bay", "(x)", "\"q\"", "€", "[y]", "stock,"];

/** A tree as the server writes it, its names made of what is inside them as a browser makes them, and now and then not. */
function generate(seed) {
  const rand = seeded(seed);
  let uid = 0;
  const words = () => Array.from({ length: 1 + rand(3) }, () => WORDS[rand(WORDS.length)]).join(" ");
  const node = (depth) => {
    const control = rand(4) === 0;
    const role = control ? CONTROLS[rand(CONTROLS.length)] : BOXES[rand(BOXES.length)];
    const text = role === "StaticText" || role === "LineBreak";
    const it = { uid: `1_${++uid}`, role, control, kids: [], attrs: !text && rand(6) === 0 ? " focusable" : "" };
    if (role === "StaticText") it.name = words();
    else if (role === "LineBreak") it.name = "\n";
    else {
      if (depth < 4) it.kids = Array.from({ length: rand(4) }, () => node(depth + 1));
      const inside = it.kids.map((kid) => kid.name).filter(Boolean).join(rand(3) ? " " : "\n").trim();
      it.name = rand(3) === 0 ? "" : rand(4) === 0 ? words() : inside;
    }
    if (role === "link") it.attrs += ` url="${SITE}/p/${uid}"`;
    return it;
  };
  return { uid: "1_0", role: "RootWebArea", name: "Depot stock a 1", attrs: ` url="${SITE}/depot"`, kids: Array.from({ length: 1 + rand(5) }, () => node(1)) };
}

const flat = (node, depth = 0, around = []) => [{ node, depth, around }, ...node.kids.flatMap((kid) => flat(kid, depth + 1, [...around, node]))];
const write = (root) => `## Latest page snapshot\n${flat(root).map(({ node, depth }) => `${"  ".repeat(depth)}uid=${node.uid} ${node.role}${node.name ? ` "${node.name}"` : ""}${node.attrs}`).join("\n")}\n`;
const wordsOf = (text) => text.split(/\s+/).filter(Boolean);
const isSubsequence = (part, whole) => {
  let at = 0;
  for (const word of whole) if (at < part.length && word === part[at]) at++;
  return at === part.length;
};

test("over generated trees every control, its uid and every word survive in order, and no uid is made up", () => {
  for (let seed = 1; seed <= 3000; seed++) {
    const root = generate(seed);
    const whole = write(root);
    const short = shortReading(whole);
    const why = `seed ${seed}:\n${whole}\n--- short ---\n${short}`;
    const all = flat(root);
    const kept = [...short.matchAll(/^ *uid=(\S+) /gm)].map((m) => m[1]);
    assert.ok(isSubsequence(kept, all.map(({ node }) => node.uid)), `a uid out of place or made up, ${why}`);
    const shown = new Set(kept);
    const dropped = new Map(); // holder -> the words left to its name
    for (const { node, around } of all) {
      if (shown.has(node.uid)) {
        const name = node.name && node.role !== "LineBreak" ? ` "${node.name.replace(/\s*\n\s*/g, " ")}"` : "";
        const role = node.role === "StaticText" ? "" : ` ${node.role}`;
        const line = short.split("\n").find((l) => l.trimStart().startsWith(`uid=${node.uid} `));
        assert.equal(line.trim(), `uid=${node.uid}${role}${name}${node === root ? node.attrs : node.attrs.replace(`${SITE}/`, "/")}`, why);
        continue;
      }
      assert.ok(!node.control && node.attrs === "", `a control or an element with a state was left out: ${node.uid}, ${why}`);
      if (!node.name?.trim()) continue;
      const holder = around.findLast((above) => shown.has(above.uid) && above !== root && isSubsequence(wordsOf(node.name), wordsOf(above.name)));
      assert.ok(holder, `the words of ${node.uid} are nowhere around it, ${why}`);
      dropped.set(holder, [...(dropped.get(holder) ?? []), ...wordsOf(node.name)]);
    }
  }
});

test("a tree of 400,000 characters is shortened in well under a second", () => {
  const rows = [];
  for (let i = 0; rows.join("\n").length < 400_000; i += 50) {
    for (let j = i; j < i + 50; j++) rows.push(`  uid=1_${j}a cell "Item ${j}"`.replace("a cell", " cell"), `    uid=2_${j} link "Item ${j}" url="${SITE}/items/${j}"`, `      uid=3_${j} StaticText "Item ${j}"`);
  }
  const whole = page(...rows);
  const from = performance.now();
  const short = shortReading(whole);
  assert.ok(performance.now() - from < 1000);
  assert.ok(short.length < whole.length * 0.6);
});

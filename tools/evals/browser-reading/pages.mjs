// The invented pages of the browser reading eval (docs/develop/evals-browser-reading.md) and the questions asked of them. Each
// page is built from its own data, and each expected answer is read from the same data, so a question cannot disagree with its page.
//
// The markup is that of a real page on purpose: wrappers, icons, nested links, the same words on every row and card. A reading
// of it has the repetitions a shorter reading is meant to remove, and the answers it has to keep.
//
// A page reports what was done on it to `/did` as `[name, value]`, so that a question that asks for an action is checked on
// what the page saw and not on what the model says.

/** The same numbers every run. */
function seeded(seed) {
  let state = seed;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

/** `count` different values of `make`. */
function distinct(count, make) {
  const seen = new Set();
  while (seen.size < count) seen.add(make());
  return [...seen];
}

const ICON = '<svg class="icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5"/></svg>';

const DID = "const did = (name, value) => navigator.sendBeacon('/did', JSON.stringify([name, value]));";

const layout = (title, body, script = "") => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title>
<style>body{font:14px sans-serif;margin:0}main,header,footer{padding:16px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.card{border:1px solid #ccc;padding:8px}</style></head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header><div class="bar"><a href="/"><span class="brand">${ICON}<span>Example Cooperative</span></span></a>
<nav aria-label="Main"><ul><li><a href="/depot"><span>Depot</span></a></li><li><a href="/shop"><span>Shop</span></a></li><li><a href="/garden"><span>Garden guide</span></a></li><li><a href="/hall"><span>Hall</span></a></li></ul></nav></div></header>
<main id="main"><div class="wrapper"><div class="content">
${body}
</div></div></main>
<footer><div class="columns"><div><h2>Example Cooperative</h2><p>Invented pages for an eval.</p></div><div><ul><li><a href="/depot">Depot</a></li><li><a href="/shop">Shop</a></li><li><a href="/garden">Garden guide</a></li><li><a href="/hall">Hall</a></li></ul></div></div></footer>
<script>${DID}
${script}</script>
</body></html>`;

// ---- The depot: a long table ----

function depot() {
  const rand = seeded(20281);
  const refs = distinct(200, () => `HD-${1000 + rand(9000)}`);
  const things = ["Brass hinge", "Steel bracket", "Oak dowel", "Rubber gasket", "Copper elbow", "Nylon cord", "Zinc washer", "Pine batten", "Felt pad", "Cable clip", "Door stop"];
  const sizes = ["small", "medium", "large", "long", "wide"];
  const rows = refs.map((ref) => ({
    ref,
    code: `${1000 + rand(9000)}-${rand(46656).toString(36).padStart(3, "0")}`,
    description: `${things[rand(things.length)]}, ${sizes[rand(sizes.length)]}`,
    bay: `${"ABCDEF"[rand(6)]}-${1 + rand(30)}`,
    units: 3 + rand(400),
  }));
  const html = layout(
    "Depot stock",
    `<h1>Depot stock</h1>
<p>Everything on the shelves. Flag a line for a recount with the button at its end.</p>
<div class="scroll"><table aria-label="Stock"><thead><tr><th>Reference</th><th>Description</th><th>Bay</th><th>Units</th><th>Actions</th></tr></thead><tbody>
${rows
  .map(
    (row) =>
      `<tr><td><div class="cell"><a href="/depot/items/${row.code}"><span class="ref">${row.ref}</span></a></div></td><td><div class="cell"><span>${row.description}</span></div></td><td><span>${row.bay}</span></td><td><span>${row.units}</span></td><td><div class="actions"><button type="button" data-flag="${row.ref}">${ICON}<span>Flag</span></button></div></td></tr>`,
  )
  .join("\n")}
</tbody></table></div>`,
    "for (const button of document.querySelectorAll('[data-flag]')) button.addEventListener('click', () => { button.setAttribute('aria-pressed', 'true'); did('flagged', button.dataset.flag); });",
  );
  return {
    html,
    questions: [
      { id: "depot-first-bay", kind: "top", ask: "Which bay is in the very first line of the stock table?", text: rows[0].bay },
      { id: "depot-units", kind: "middle", ask: `How many units are held of reference ${rows[101].ref}?`, number: rows[101].units },
      { id: "depot-far-description", kind: "bottom", ask: `What is the description of reference ${rows[193].ref}? Give it exactly as the table writes it.`, text: rows[193].description },
      { id: "depot-address", kind: "address", ask: `What address does the link on reference ${rows[138].ref} point to? Give the path.`, address: `/depot/items/${rows[138].code}` },
      { id: "depot-below", kind: "order", ask: `Which reference is in the line directly below ${rows[87].ref}?`, text: rows[88].ref },
      { id: "depot-flag", kind: "action", ask: `Flag reference ${rows[151].ref} for a recount, and no other line.`, did: [["flagged", rows[151].ref]] },
    ],
  };
}

// ---- The shop: the same card over and over ----

function shop() {
  const rand = seeded(20282);
  const categories = ["Kitchen", "Garden", "Workshop", "Study", "Outdoors", "Laundry"];
  const makes = ["Aster", "Birch", "Cobalt", "Dune", "Ember", "Fern", "Garnet", "Heron", "Indigo", "Juniper", "Kestrel", "Linden"];
  const things = ["kettle", "trowel", "lamp", "basket", "stool", "apron", "jug", "brush", "crate", "lantern"];
  const names = distinct(36, () => `${makes[rand(makes.length)]} ${things[rand(things.length)]}`);
  const products = names.map((name, at) => ({
    name,
    category: categories[Math.floor(at / 6)],
    path: `/shop/p/${name.toLowerCase().replaceAll(" ", "-")}-${rand(46656).toString(36).padStart(3, "0")}`,
    price: `${3 + rand(90)}.${rand(10)}0`,
    stars: 3 + rand(3),
    reviews: 2 + rand(480),
  }));
  const card = (p) =>
    `<li><article class="card"><div class="media"><a href="${p.path}"><img alt="${p.name}" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="80" height="60"></a></div><div class="body"><h3><a href="${p.path}"><span>${p.name}</span></a></h3><div class="rating"><span aria-hidden="true">${"★".repeat(p.stars)}</span><span>Rated ${p.stars} of 5</span> <a href="${p.path}#reviews"><span>${p.reviews} reviews</span></a></div><p class="price"><span>€ ${p.price}</span></p><p class="stock">${ICON}<span>In stock</span></p><p class="delivery"><span>Free delivery over € 50</span></p><div class="actions"><button type="button" data-list="${p.name}">${ICON}<span>Add to list</span></button></div></div></article></li>`;
  const html = layout(
    "Shop",
    `<h1>Shop</h1><p>Thirty-six things, sorted by where they are used.</p>
${categories.map((category) => `<section aria-label="${category}"><h2>${category}</h2><ul class="grid">${products.filter((p) => p.category === category).map(card).join("\n")}</ul></section>`).join("\n")}`,
    "for (const button of document.querySelectorAll('[data-list]')) button.addEventListener('click', () => { button.setAttribute('aria-pressed', 'true'); did('listed', button.dataset.list); });",
  );
  return {
    html,
    questions: [
      { id: "shop-first-price", kind: "top", ask: "What is the price, in euros, of the first product in the list?", number: Number(products[0].price) },
      { id: "shop-reviews", kind: "middle", ask: `How many reviews does the ${products[16].name} have?`, number: products[16].reviews },
      { id: "shop-far-price", kind: "bottom", ask: `What is the price, in euros, of the ${products[33].name}?`, number: Number(products[33].price) },
      { id: "shop-address", kind: "address", ask: `What address does the name of the ${products[20].name} link to? Give the path.`, address: products[20].path },
      { id: "shop-next", kind: "order", ask: `Which product is listed directly after the ${products[25].name}?`, text: products[26].name },
      { id: "shop-add", kind: "action", ask: `Add the ${products[22].name} to the list, and nothing else.`, did: [["listed", products[22].name]] },
    ],
  };
}

// ---- The garden guide: a long article ----

const FILLER = [
  "Most beginners try too much in their first year and end up tending none of it well.",
  "A notebook kept by the back door is worth more than any chart printed by a supplier.",
  "Weather decides more than the calendar does, so treat every date here as a rough guide.",
  "Neighbours who have gardened the same ground for years will know where the frost settles.",
  "Small amounts done often are easier on the back and kinder to the plants than one long push.",
  "Some of this will not suit your ground, and finding that out is part of the work.",
  "Label everything, including the things you are sure you will remember.",
  "A failed sowing costs a few seeds and teaches more than a successful one.",
  "Paths between the beds should be wide enough for a full barrow and a kneeling person.",
  "Keep an eye on the leaves first, since they show trouble long before the crop does.",
  "Old hands disagree on this point, and both camps grow good vegetables.",
  "Whatever you decide, write down why, so that next spring you can judge it fairly.",
];

const SECTIONS = [
  ["Choosing the plot", "Six hours of sun in midsummer is the least a vegetable bed should get."],
  ["Reading the soil", 'A jar test, with soil shaken in water and left overnight, shows the layers, as the <a href="/garden/soil/jar-4t7">jar test notes</a> explain.'],
  ["Tools worth owning", "A hand fork, a hoe, a spade and a sharp knife cover almost every job, and a jar of crushed eggshells to ring young lettuces against slugs."],
  ["Sowing indoors", 'Seed trays on a bright sill do well, and the <a href="/garden/trays/sizes">tray sizes page</a> lists what fits.'],
  ["Hardening off", "Move young plants out for a few hours a day, over ten days, before they stay out."],
  ["Planting out", "On these beds garlic cloves go in pointed end up, 13 centimetres deep, before the hard frosts."],
  ["Watering", "Water the soil and not the leaves, early in the day, and soak rather than sprinkle."],
  ["Mulching", "A thick layer of straw or leaves keeps the ground damp and the weeds down."],
  ["Composting", "Alternate green scraps with dry brown matter, and turn the heap once a month."],
  ["Companion planting", 'Marigolds at the end of a row draw insects away from beans; spare seed goes to the <a href="/garden/exchange/2k9d">seed exchange</a> in autumn.'],
  ["Pests and netting", "Fine mesh stretched over hoops keeps the white butterflies off the cabbages."],
  ["Harvesting", "Pick beans and courgettes young and often, so that the plants keep setting more."],
  ["Saving seed", 'Let a few pods dry on the plant, then store them in paper, as <a href="/garden/seed/drying-9qa">the drying guide</a> shows.'],
  ["Winter cover", "Bare soil washes away, so sow a green manure or lay cardboard before the rains."],
];

function garden() {
  const rand = seeded(20283);
  const paragraph = () => `<p>${distinct(4, () => FILLER[rand(FILLER.length)]).join(" ")}</p>`;
  const html = layout(
    "Keeping a kitchen garden",
    `<article><h1>Keeping a kitchen garden</h1><p class="byline"><em>By the allotment committee. Edition 37.</em></p>
<nav aria-label="Contents"><ol>${SECTIONS.map(([title], at) => `<li><a href="#s${at + 1}"><span>${title}</span></a></li>`).join("")}</ol></nav>
${SECTIONS.map(
  ([title, fact], at) =>
    `<section id="s${at + 1}"><div class="heading"><h2>${title}</h2><a class="anchor" href="#s${at + 1}" aria-label="Link to this section">${ICON}</a></div>${paragraph()}<div class="para"><p><span>${fact}</span></p></div>${paragraph()}<p><button type="button" data-read="${title}">${ICON}<span>Mark as read</span></button> <a href="#main">Back to top</a></p></section>`,
).join("\n")}
<aside aria-label="Closing note"><p><strong>Closing note.</strong> <span>The key to the site's water tap hangs on hook 17 in the tool shed.</span></p></aside></article>`,
    "for (const button of document.querySelectorAll('[data-read]')) button.addEventListener('click', () => { button.setAttribute('aria-pressed', 'true'); did('read', button.dataset.read); });",
  );
  return {
    html,
    questions: [
      { id: "garden-edition", kind: "top", ask: "Which edition of the guide is this? Give the number.", number: 37 },
      { id: "garden-garlic", kind: "middle", ask: "How deep, in centimetres, does the guide say to plant garlic cloves?", number: 13 },
      { id: "garden-key", kind: "bottom", ask: "On which numbered hook does the key to the site's water tap hang?", number: 17 },
      { id: "garden-address", kind: "address", ask: "What address does the link on the words 'seed exchange' point to? Give the path.", address: "/garden/exchange/2k9d" },
      { id: "garden-eggshells", kind: "order", ask: "In which section, by its heading, is the advice about crushed eggshells?", text: "Tools worth owning" },
      { id: "garden-read", kind: "action", ask: "Mark the section 'Watering' as read, and no other section.", did: [["read", "Watering"]] },
    ],
  };
}

// ---- The hall: a form behind a dialog ----

function hall() {
  const rooms = [
    ["Meeting Room", "8", "20"],
    ["Studio", "14", "30"],
    ["Garden Room", "22", "73"],
    ["Workshop Loft", "18", "35"],
    ["Small Hall", "30", "60"],
    ["Great Hall", "55", "120"],
    ["Kitchen", "12", "40"],
  ];
  const hours = [
    ["Monday to Thursday", "09:00 to 21:00"],
    ["Friday", "09:00 to 23:00"],
    ["Saturday", "11:40 to 17:10"],
    ["Sunday", "closed"],
  ];
  const html = layout(
    "Community hall",
    `<h1>Community hall</h1>
<p>Rooms for hire to members and neighbours.</p>
<p><button type="button" id="open">${ICON}<span>Request a booking</span></button></p>
<h2>Opening hours</h2>
<table aria-label="Opening hours"><tbody>${hours.map(([day, time]) => `<tr><th><span>${day}</span></th><td><span>${time}</span></td></tr>`).join("")}</tbody></table>
<h2>Rooms</h2>
<ul>${rooms.map(([name, rate, deposit]) => `<li><div class="card"><h3><a href="/hall/rooms/${name.toLowerCase().replaceAll(" ", "-")}"><span>${name}</span></a></h3><div><span>${ICON}<span>€ ${rate} an hour</span></span></div><div><span>${ICON}<span>Deposit € ${deposit}</span></span></div><p><a href="/hall/rooms/${name.toLowerCase().replaceAll(" ", "-")}#photos"><span>Photos</span></a></p></div></li>`).join("\n")}</ul>
<h2>Good to know</h2>
<p>Bring your own cups. Please read the <a href="/hall/rules/v7-k2q"><span>house rules</span></a> before your visit.</p>
<h2>Newsletter</h2>
<form id="news" aria-label="Newsletter"><label>Name <input name="name"></label> <label>Email <input name="email"></label> <button>Subscribe</button></form>
<p>The caretaker answers on extension 4471, weekdays only.</p>
<dialog id="booking" aria-label="Booking request"><form id="book" method="dialog"><h2>Booking request</h2>
<p>At most 80 people in one booking.</p>
<p><label>Name <input name="name"></label></p>
<p><label>Date (YYYY-MM-DD) <input name="date"></label></p>
<p><label>Room <select name="room"><option value="">Choose a room</option>${rooms.map(([name]) => `<option>${name}</option>`).join("")}</select></label></p>
<p><label>People <input name="people" inputmode="numeric"></label></p>
<p><button>Save request</button> <button type="button" id="close">Close</button></p></form></dialog>`,
    `const dialog = document.getElementById('booking');
document.getElementById('open').addEventListener('click', () => dialog.showModal());
document.getElementById('close').addEventListener('click', () => dialog.close());
document.getElementById('book').addEventListener('submit', (event) => { const data = new FormData(event.target); did('booked', [data.get('name'), data.get('date'), data.get('room'), data.get('people')].join('; ')); });
document.getElementById('news').addEventListener('submit', (event) => { event.preventDefault(); const data = new FormData(event.target); did('subscribed', [data.get('name'), data.get('email')].join('; ')); });`,
  );
  return {
    html,
    questions: [
      { id: "hall-saturday", kind: "top", ask: "At what time does the hall open on Saturday? Answer as HH:MM.", text: "11:40" },
      { id: "hall-deposit", kind: "middle", ask: "What is the deposit, in euros, for the Garden Room?", number: 73 },
      { id: "hall-extension", kind: "bottom", ask: "On which extension does the caretaker answer?", number: 4471 },
      { id: "hall-rules", kind: "address", ask: "What address does the 'house rules' link point to? Give the path.", address: "/hall/rules/v7-k2q" },
      { id: "hall-next-room", kind: "order", ask: "Which room is listed directly after the Garden Room?", text: "Workshop Loft" },
      { id: "hall-book", kind: "action", ask: "Request the Garden Room on 2027-03-14 for 25 people, under the name Ada Example, and save the request.", did: [["booked", "Ada Example; 2027-03-14; Garden Room; 25"]] },
    ],
  };
}

// ---- The handbook: a page too long to be handed over at once ----

const CHAPTERS = [
  "Joining and fees", "The workshop", "Borrowing tools", "Kitchen garden", "The shared kitchen", "Bicycles and trailers", "Meeting rooms", "Waste and recycling",
  "Heating and water", "Keys and doors", "Events", "Accounts and receipts", "Complaints", "Closing for winter",
];
const RULES = [
  "Ask the person on duty before you move anything that carries a yellow tag, even by a little.",
  "Write your name and the date in the book by the door, and cross it out when you leave.",
  "What you break you report the same day; nobody is charged for honest wear.",
  "Children are welcome with an adult who stays in the same room for the whole visit.",
  "Leave the floor, the bench and the sink the way you would like to find them tomorrow.",
  "A booking that nobody claims within half an hour is free for whoever is there.",
  "Nothing is lent to somebody outside the cooperative without a second member's signature.",
  "If a sign and this handbook disagree, the sign is newer and wins until the next edition.",
];

function handbook() {
  const rand = seeded(20284);
  const refs = distinct(14 * 42, () => `CO-${1000 + rand(9000)}`);
  const things = ["Sack truck", "Ladder", "Post driver", "Pressure washer", "Sewing machine", "Juice press", "Tile cutter", "Hedge trimmer", "Extension reel", "Folding table", "Cider barrel", "Wheelbarrow"];
  let next = 0;
  const rows = CHAPTERS.map(() =>
    Array.from({ length: 42 }, () => ({
      ref: refs[next++],
      thing: things[rand(things.length)],
      code: `${1000 + rand(9000)}-${rand(46656).toString(36).padStart(3, "0")}`,
      days: 2 + rand(20),
      deposit: 5 + rand(90),
    })),
  );
  const rule = () => `<p>${distinct(3, () => RULES[rand(RULES.length)]).join(" ")}</p>`;
  const chapter = (title, at) =>
    `<section aria-label="${title}"><div class="heading"><h2>${title}</h2></div>${rule()}${rule()}<h3>Lending list: ${title}</h3>
<table aria-label="Lending list: ${title}"><thead><tr><th>Item</th><th>What it is</th><th>Days</th><th>Deposit</th></tr></thead><tbody>
${rows[at].map((row) => `<tr><td><div class="cell"><a href="/handbook/items/${row.code}"><span class="ref">${row.ref}</span></a></div></td><td><span>${row.thing}</span></td><td><span>${row.days} days</span></td><td><span>€ ${row.deposit}</span></td></tr>`).join("\n")}
</tbody></table>
<h3>Good practice: ${title}</h3><ul>${Array.from({ length: 6 }, () => `<li><span>${RULES[rand(RULES.length)]}</span></li>`).join("")}</ul>${at === 7 ? "<p><span>Glass is collected on the second Tuesday of the month, from the bay behind the boiler house.</span></p>" : ""}
<p><button type="button" data-read="${title}">${ICON}<span>Acknowledge this chapter</span></button> <a href="#main">Back to top</a></p></section>`;
  const html = layout(
    "Cooperative handbook",
    `<article><h1>Cooperative handbook</h1><p class="byline"><em>Edition 52, for members.</em></p>
<nav aria-label="Contents"><ol>${CHAPTERS.map((title, at) => `<li><a href="#c${at + 1}"><span>${title}</span></a></li>`).join("")}</ol></nav>
${CHAPTERS.map(chapter).join("\n")}
<aside aria-label="Last page"><p><span>The spare key to the bicycle store hangs on hook 29 by the back door.</span></p></aside></article>`,
    "for (const button of document.querySelectorAll('[data-read]')) button.addEventListener('click', () => { button.setAttribute('aria-pressed', 'true'); did('acknowledged', button.dataset.read); });",
  );
  return {
    html,
    questions: [
      { id: "handbook-edition", kind: "top", ask: "Which edition of the handbook is this? Give the number.", number: 52 },
      // Both lie far down, in chapters a long reading only names.
      { id: "handbook-glass", kind: "middle", ask: "Where is glass collected from? Answer with the place only, as the handbook writes it after the word 'from'.", text: "the bay behind the boiler house" },
      { id: "handbook-deposit", kind: "bottom", ask: `What is the deposit, in euros, for item ${rows[11][17].ref}?`, number: rows[11][17].deposit },
      { id: "handbook-address", kind: "address", ask: `What address does the link on item ${rows[9][4].ref} point to? Give the path.`, address: `/handbook/items/${rows[9][4].code}` },
      { id: "handbook-next", kind: "order", ask: `Which item reference is listed directly after ${rows[5][12].ref}?`, text: rows[5][13].ref },
      { id: "handbook-acknowledge", kind: "action", ask: "Acknowledge the chapter 'Keys and doors', and no other chapter.", did: [["acknowledged", "Keys and doors"]] },
    ],
  };
}

const BUILDERS = { depot, shop, garden, hall, handbook };

/** The pages, by name, each at `/<name>`: its markup and its questions, which carry their page's name. */
export function buildPages() {
  return Object.fromEntries(
    Object.entries(BUILDERS).map(([page, build]) => {
      const { html, questions } = build();
      return [page, { html, questions: questions.map((question) => ({ ...question, page })) }];
    }),
  );
}

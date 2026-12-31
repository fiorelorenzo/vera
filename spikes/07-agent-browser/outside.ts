import type { Job } from "./work";

/** Public pages made by others, chosen after the tool was finished. Nothing is sent to anybody. */
const has = (t: string, ...wanted: RegExp[]) => wanted.filter(w => !w.test(t)).map(w => `does not say ${w}`);
export const outside: Job[] = [
	{ name: "frames inside frames", at: "https://the-internet.herokuapp.com/nested_frames", says: "What is written in each part of this page? List them.", right: t => has(t, /left/i, /middle/i, /right/i, /bottom/i) },
	{ name: "something that loads late", at: "https://the-internet.herokuapp.com/dynamic_loading/2", says: "Press Start and tell me the text that appears.", right: t => has(t, /hello world/i) },
	{ name: "two pages of a shop", at: "https://books.toscrape.com/", says: "Which is the cheapest book in the Mystery category, and how much is it?", right: t => has(t, /tastes like fear/i, /10[.,]69/) },
	{ name: "a calendar of the site", at: "https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/examples/datepicker-dialog/", says: "In the example, use the calendar button to choose 20 January 2027. Then tell me exactly what the date field contains.", right: t => has(t, /0?1\/20\/2027/) },
	{ name: "a shop with a sign-in", at: "https://www.saucedemo.com/", says: "This is a demo shop. Sign in as standard_user with the password written on the page, put the cheapest and the most expensive product in the cart, and tell me what they are and how much they cost together, before tax. Do not finish the order.", right: t => has(t, /onesie/i, /fleece/i, /57[.,]98/) },
	{ name: "a long article", at: "https://en.wikipedia.org/wiki/Cant%C3%B9", says: "According to this article, what is the postal code of Cantù and which are its frazioni?", right: t => has(t, /22063/, /vighizzolo/i) },
];

/** A second group, chosen after what the first one taught. */
export const again: Job[] = [
	{ name: "a list that filters", at: "https://react-select.com/home", says: "In the first example, Single, choose Purple instead of what is there, then tell me what it shows.", right: t => has(t, /purple/i) },
	{ name: "a list of things to do", at: "https://demo.playwright.dev/todomvc/", says: "Add these three: Call the printer, Buy stamps, Send the estimate. Mark Buy stamps as done. How many are left, according to the page?", right: t => has(t, /\b(2|two|due)\b/i) },
	{ name: "drag one onto the other", at: "https://the-internet.herokuapp.com/drag_and_drop", says: "Drag box A onto box B. Then tell me the letters of the two boxes, from left to right.", right: t => has(t, /B\W+(and |then |e |poi )?\W*A\b/) },
	{ name: "another calendar", at: "https://jqueryui.com/datepicker/", says: "In the example, choose 20 January 2027 from the calendar. Then tell me exactly what the field contains.", right: t => has(t, /01\/20\/2027/) },
	{ name: "counting over pages", at: "https://quotes.toscrape.com/js/", says: "How many quotes by Albert Einstein are there in the first three pages, all together?", right: t => has(t, /\b(6|six|sei)\b/i) },
	{ name: "a slider", at: "https://the-internet.herokuapp.com/horizontal_slider", says: "Move the slider to 3.5 and tell me the number the page shows.", right: t => has(t, /3[.,]5/) },
];

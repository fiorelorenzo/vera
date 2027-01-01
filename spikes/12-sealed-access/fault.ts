/**
 * For the checks only, loaded before the page with `--preload`: the first call of one kind never reaches the browser,
 * so its answer never comes. It is what a page that changes under a call looks like from here.
 */
import { Cdp } from "./box";

let lose = process.env.VERA_SEALED_LOSE;
// "answers": from the first browser nothing comes back at all, as when its channel dies.
let deaf: Cdp | undefined;
const receive = Cdp.prototype.receive;
Cdp.prototype.receive = function (this: Cdp, message: string) {
	if (this !== deaf) receive.call(this, message);
};
const send = Cdp.prototype.send;
Cdp.prototype.send = function (this: Cdp, ...args: Parameters<typeof send>) {
	if (lose === "answers" && args[0] === "Target.getTargets") (deaf = this), (lose = undefined);
	if (args[0] !== lose) return send.apply(this, args);
	// The checks wait for this: on a busy computer the browser can take long to get there.
	console.log(`lost on purpose: ${lose}`);
	lose = undefined;
	const write = this.write;
	Object.assign(this, { write: async () => {} });
	const asked = send.apply(this, args);
	Object.assign(this, { write });
	return asked;
};

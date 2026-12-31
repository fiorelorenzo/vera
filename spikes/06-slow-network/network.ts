/** The network between: adds time, limits speed, and cuts or freezes connections without telling anybody. */
import { type Socket, createServer, connect } from "node:net";

export function network(port: number, way = { delay: 0, bytesPerSecond: Infinity }) {
	const open = new Set<Socket>();
	let frozen = false;
	const pass = (from: Socket, to: Socket) => {
		let free = 0;
		from.on("data", data => {
			if (frozen) return;
			// In small pieces, as on a real line: a large one would look like a long silence.
			for (let i = 0; i < data.length; i += 1400) {
				const piece = data.subarray(i, i + 1400);
				const now = performance.now();
				free = Math.max(free, now) + (piece.length / way.bytesPerSecond) * 1000;
				setTimeout(() => !to.destroyed && to.write(piece), free - now + way.delay);
			}
		});
		from.on("close", () => setTimeout(() => to.destroy(), way.delay));
		from.on("error", () => to.destroy());
	};
	const server = createServer(phone => {
		if (frozen) return void open.add(phone);
		const inside = connect(port, "127.0.0.1");
		open.add(phone).add(inside);
		phone.setNoDelay(true), inside.setNoDelay(true);
		pass(phone, inside), pass(inside, phone);
	});
	return {
		way,
		listen: () => new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port))),
		/** Closes everything, as when the phone changes from Wi-Fi to mobile. */
		cut() {
			for (const s of open) s.destroy();
			open.clear();
		},
		/** Nothing passes and nobody is told, as in a tunnel. Afterwards the old connections are dead. */
		freeze(on: boolean) {
			frozen = on;
			if (!on) this.cut();
		},
		close: () => (server.close(), server.closeAllConnections?.()),
	};
}

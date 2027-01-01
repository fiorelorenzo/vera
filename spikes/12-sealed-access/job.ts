/** A job of a person on one of their sites: the packet lent, a space of its own, the agent's two tools in it. */
import type { Box } from "./box";
import { Hand } from "./hand";
import { type Opened, load, withPacket } from "./open";
import type { Site } from "./packet";
import type { Vault } from "./vault";

export async function work<T>(vault: Vault, person: string, site: Site, job: (hand: Hand, opened: Opened) => Promise<T>, box?: Box) {
	return withPacket(
		vault,
		person,
		site,
		async opened => {
			// Read once the packet is lent: it is the one in the space.
			const packet = load(vault, person, site.id)!;
			const hand = await Hand.start(opened.page, opened.context, packet.state, packet.view);
			try {
				return await job(hand, opened);
			} finally {
				hand.stop();
			}
		},
		box,
	);
}

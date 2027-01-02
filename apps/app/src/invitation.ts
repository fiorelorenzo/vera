import { type Failure, type Invitation, invitation } from "@vera/client";
import { useEffect, useState } from "react";
import { failureOf } from "./failures";

/** Between two readings of an invitation that did not come. */
const AGAIN_MS = 3000;

/** The invitation whose link was opened here, while `wanted`. One that cannot be read now is read again by itself. */
export function useInvitation(wanted: boolean) {
	const [invite, setInvite] = useState<Invitation | null>(null);
	const [unread, setUnread] = useState<Failure>();
	useEffect(() => {
		let live = true;
		let timer = 0;
		const read = () =>
			invitation().then(
				(found) => {
					if (!live) return;
					setInvite(found);
					setUnread(undefined);
				},
				(error) => {
					if (!live) return;
					setUnread(failureOf(error));
					timer = window.setTimeout(read, AGAIN_MS);
				},
			);
		if (wanted) void read();
		return () => {
			live = false;
			window.clearTimeout(timer);
			setInvite(null);
			setUnread(undefined);
		};
	}, [wanted]);
	return { invite, unread };
}

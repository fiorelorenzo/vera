import { type Agent, type Connection, type Listed, type Work, type WorkState, watchWork } from "@vera/client";
import { asking, LiveContext, named, Request } from "@vera/conversation";
import { useEffect, useState } from "react";
import { NO_STATE, useLive } from "./live";

/** What an agent waits for, answered where it is read: the same card as in its conversation. */
export function Asked({
	talk,
	agent,
	name,
	connection,
}: {
	talk: Listed;
	agent: Agent | undefined;
	/** What the agent is called where it is no longer there. */
	name: string;
	connection: Connection;
}) {
	const [{ work, state }, setWork] = useState<{ work: readonly Work[]; state: WorkState }>({
		work: [],
		state: NO_STATE,
	});
	// What cannot be watched is answered in its conversation, which the row above opens.
	useEffect(
		() =>
			watchWork(
				talk.id,
				(work, state) => setWork({ work, state }),
				() => {},
			),
		[talk.id],
	);
	const live = useLive(talk.id, {
		name: agent?.name ?? name,
		look: agent?.look,
		work,
		state,
		offline: connection !== "online",
		yours: talk.yours,
	});
	const request = asking(work);
	if (!request) return null;
	const step = request.ask.kind === "permission" ? request.ask.step : null;
	const tool = work.find((one) => one.did === "step" && one.step === step);
	return (
		<LiveContext value={live}>
			{/* The yes is the colour of the agent, as in its conversation. */}
			<div data-colour={agent?.look.colour}>
				<Request
					request={request.request}
					ask={request.ask}
					closed={request.closed}
					tool={
						tool?.did === "step" ? tool.tool : request.ask.kind === "permission" ? named(request.ask.call) : undefined
					}
				/>
			</div>
		</LiveContext>
	);
}

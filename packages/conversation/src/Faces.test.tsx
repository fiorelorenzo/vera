import { cleanup, render } from "@testing-library/react";
import type { Message } from "@vera/client";
import type { Look } from "@vera/ui";
import { afterEach, expect, test } from "vitest";
import { Messages } from "./Messages";

afterEach(cleanup);
const said = (id: string, kind: "person" | "agent"): Message => ({
	id,
	author: { kind, id: kind },
	at: 0,
	text: id,
	state: { over: "done" },
	files: [],
	sending: null,
});

test("a screen that builds the face anew each time does not redraw the messages", () => {
	let read = 0;
	const message = {
		...said("1", "agent"),
		get text() {
			read++;
			return "Eccomi";
		},
	};
	const messages = [message];
	const face = (): Look => ({ colour: "blue", character: "owl" });
	const { rerender } = render(<Messages agent="Ada" messages={messages} face={face()} />);
	const drawn = read;
	rerender(<Messages agent="Ada" messages={messages} face={face()} />);
	expect(read).toBe(drawn);
	rerender(<Messages agent="Ada" messages={messages} face={{ ...face(), colour: "coral" }} />);
	expect(read).toBeGreaterThan(drawn);
});

test("the face is by the first message of a run, not by every one", () => {
	const messages = [said("1", "agent"), said("2", "agent"), said("3", "person"), said("4", "agent")];
	const { container } = render(
		<Messages agent="Ada" messages={messages} face={{ colour: "blue", character: "owl" }} />,
	);
	const faces = [...container.querySelectorAll("[role=listitem]")].map(
		(row) => row.querySelectorAll("[data-character]").length,
	);
	expect(faces).toEqual([1, 0, 0, 1]);
});

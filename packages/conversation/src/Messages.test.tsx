import { cleanup, render, screen } from "@testing-library/react";
import type { Message } from "@vera/client";
import { LanguageContext } from "@vera/ui";
import { afterEach, expect, test } from "vitest";
import { Messages } from "./Messages";

afterEach(cleanup);
const message = (
	id: string,
	kind: "person" | "agent",
	text: string,
	state: Message["state"] = { over: "done" },
): Message => ({
	id,
	author: { kind, id: kind },
	at: 0,
	text,
	state,
	files: [],
	sending: null,
});

test("who speaks can be heard, not only seen", () => {
	render(
		<LanguageContext value="it">
			<Messages agent="Ada" messages={[message("1", "person", "Ciao"), message("2", "agent", "Eccomi")]} />
		</LanguageContext>,
	);
	expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["TuCiao", "AdaEccomi"]);
});

test("an answer says when it is being written, and why it ended early", () => {
	const { rerender } = render(<Messages agent="Ada" messages={[message("1", "agent", "Half", "writing")]} />);
	expect(screen.getByRole("listitem").getAttribute("aria-busy")).toBe("true");
	expect(screen.getByLabelText("Writing")).toBeTruthy();
	rerender(<Messages agent="Ada" messages={[message("1", "agent", "Half", { over: "stopped" })]} />);
	expect(screen.queryByLabelText("Writing")).toBeNull();
	expect(screen.getByText("Stopped")).toBeTruthy();
});

test("the text of a message is never read as a page", () => {
	render(<Messages agent="Ada" messages={[message("1", "agent", "<b>bold</b>\nline")]} />);
	expect(screen.getByText(/<b>bold<\/b>/).querySelector("b")).toBeNull();
});

test("a message that has not left says that it is waiting", () => {
	render(<Messages agent="Ada" messages={[message("1", "person", "Ciao", "waiting")]} />);
	expect(screen.getByText("Waiting to be sent")).toBeTruthy();
});

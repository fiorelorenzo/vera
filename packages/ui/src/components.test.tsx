import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { HeldButton, HOLD_MS } from "./Button";
import { Face } from "./Face";
import { MessageField } from "./Field";
import { LanguageContext } from "./language";
import { Folded } from "./Panel";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const pay = () => {
	vi.useFakeTimers();
	const paid = vi.fn();
	render(<HeldButton onConfirm={paid}>Pay</HeldButton>);
	return { paid, button: screen.getByRole("button", { name: "Pay" }) };
};
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

test("a payment happens only after the whole press, once", () => {
	const { paid, button } = pay();
	fireEvent.pointerDown(button, { button: 0 });
	wait(HOLD_MS - 1);
	fireEvent.pointerUp(button);
	wait(HOLD_MS);
	expect(paid).not.toHaveBeenCalled();

	for (const key of ["Enter", " "]) {
		fireEvent.keyDown(button, { key });
		// The key repeats while it is down, and must not start the press again.
		wait(HOLD_MS / 2);
		fireEvent.keyDown(button, { key, repeat: true });
		wait(HOLD_MS / 2);
		fireEvent.keyUp(button, { key });
	}
	expect(paid).toHaveBeenCalledTimes(2);
});

test("leaving the button lets go of it", () => {
	const { paid, button } = pay();
	fireEvent.keyDown(button, { key: "Enter" });
	fireEvent.blur(button);
	wait(HOLD_MS);
	expect(paid).not.toHaveBeenCalled();
});

test("a screen reader, which cannot hold, has to ask twice", () => {
	const { paid, button } = pay();
	fireEvent.click(button, { detail: 0 });
	expect(paid).not.toHaveBeenCalled();
	expect(screen.getByRole("status").textContent).toBe("Press again to confirm");
	fireEvent.click(button, { detail: 0 });
	expect(paid).toHaveBeenCalledTimes(1);
});

test("a click of a mouse or a finger pays nothing", () => {
	const { paid, button } = pay();
	fireEvent.click(button, { detail: 1 });
	fireEvent.click(button, { detail: 1 });
	expect(paid).not.toHaveBeenCalled();
});

function Writing({ onSend }: { onSend(): void }) {
	const [value, setValue] = useState("");
	return <MessageField label="Message" value={value} onChange={setValue} onSend={onSend} onTalk={() => {}} />;
}

test("Enter sends what is written, and Shift+Enter or an empty field send nothing", () => {
	const sent = vi.fn();
	render(<Writing onSend={sent} />);
	const field = screen.getByRole("textbox", { name: "Message" });
	expect(screen.getByRole("button", { name: "Talk" })).toBeTruthy();
	fireEvent.keyDown(field, { key: "Enter" });
	fireEvent.change(field, { target: { value: "   " } });
	fireEvent.keyDown(field, { key: "Enter" });
	expect(sent).not.toHaveBeenCalled();
	fireEvent.change(field, { target: { value: "Ciao" } });
	fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
	fireEvent.keyDown(field, { key: "Enter", isComposing: true });
	expect(sent).not.toHaveBeenCalled();
	fireEvent.keyDown(field, { key: "Enter" });
	expect(sent).toHaveBeenCalledTimes(1);
	expect(screen.queryByRole("button", { name: "Talk" })).toBeNull();
	expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
});

test("the face of an agent says its name and state in the person's language", () => {
	const face = { colour: "blue", shape: "square", eyes: "one" } as const;
	const { rerender } = render(<Face look={face} name="Ada" state="waiting" />);
	expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Ada, Waiting for you");
	rerender(
		<LanguageContext value="it">
			<Face look={face} name="Ada" state="stopped" />
		</LanguageContext>,
	);
	expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Ada, Interrotto");
});

test("undo is offered only where it is true", () => {
	const undo = vi.fn();
	const { rerender } = render(<Folded onUndo={undo}>Sent</Folded>);
	fireEvent.click(screen.getByRole("button", { name: "Undo" }));
	expect(undo).toHaveBeenCalledTimes(1);
	rerender(<Folded>Paid</Folded>);
	expect(screen.queryByRole("button")).toBeNull();
});

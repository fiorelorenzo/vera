import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { announce } from "./announce";
import { Button, HeldButton, HOLD_MS, IconButton } from "./Button";
import { Dialog } from "./Dialog";
import { CHARACTERS, Face } from "./Face";
import { Field, MessageField } from "./Field";
import { List, Row } from "./List";
import { LanguageContext } from "./language";
import { Menu } from "./Menu";
import { Folded } from "./Panel";
import { EmptyState, Notice } from "./Status";
import { Tabs } from "./Tabs";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const pay = () => {
	vi.useFakeTimers();
	const paid = vi.fn();
	const view = render(
		<HeldButton onConfirm={paid} summary="84 euro to Northern Power">
			Pay
		</HeldButton>,
	);
	return { paid, button: screen.getByRole("button", { name: "Pay" }), ...view };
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

test("a screen reader, which cannot hold, activates twice and hears the amount in between", () => {
	const { paid, button } = pay();
	fireEvent.click(button, { detail: 0 });
	expect(paid).not.toHaveBeenCalled();
	expect(screen.getByRole("status").textContent).toBe("Press again to confirm: 84 euro to Northern Power");
	// The second half of one bounce is not a second activation.
	fireEvent.click(button, { detail: 0 });
	expect(paid).not.toHaveBeenCalled();
	wait(HOLD_MS);
	fireEvent.click(button, { detail: 0 });
	expect(paid).toHaveBeenCalledTimes(1);
});

test("TalkBack, whose double tap looks like a finger that does not hold, can pay the same way", () => {
	vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 16) Chrome/150");
	const { paid, button } = pay();
	const doubleTap = () => {
		const finger = { button: 0, pointerType: "mouse", width: 1, height: 1, pressure: 0, detail: 0 };
		fireEvent.pointerDown(button, finger);
		fireEvent.pointerUp(button, finger);
		fireEvent.click(button, { detail: 1 });
	};
	doubleTap();
	expect(screen.getByRole("status").textContent).toContain("84 euro");
	expect(paid).not.toHaveBeenCalled();
	wait(HOLD_MS);
	doubleTap();
	expect(paid).toHaveBeenCalledTimes(1);
});

test("an amount that changes is asked for again", () => {
	const { paid, button, rerender } = pay();
	fireEvent.click(button, { detail: 0 });
	rerender(
		<HeldButton onConfirm={paid} summary="92 euro to Northern Power">
			Pay
		</HeldButton>,
	);
	wait(HOLD_MS);
	fireEvent.click(button, { detail: 0 });
	expect(paid).not.toHaveBeenCalled();
	expect(screen.getByRole("status").textContent).toContain("92 euro");

	fireEvent.keyDown(button, { key: "Enter" });
	rerender(
		<HeldButton onConfirm={paid} summary="99 euro to Northern Power">
			Pay
		</HeldButton>,
	);
	wait(HOLD_MS);
	expect(paid).not.toHaveBeenCalled();
});

test("sliding the finger off the button lets go of the payment, and coming back does not resume it", () => {
	const { paid, button } = pay();
	vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 54));
	fireEvent.pointerDown(button, { button: 0, width: 20, height: 20 });
	fireEvent.pointerMove(button, { clientX: 100, clientY: 30 });
	fireEvent.pointerMove(button, { clientX: 100, clientY: 120 });
	fireEvent.pointerMove(button, { clientX: 100, clientY: 30 });
	wait(HOLD_MS * 2);
	expect(paid).not.toHaveBeenCalled();
});

test("a busy button keeps the focus and ignores a second press", () => {
	vi.useFakeTimers();
	const act_ = vi.fn();
	render(
		<>
			<Button busy onClick={act_}>
				Send
			</Button>
			<IconButton icon="close" label="Dismiss" busy onClick={act_} />
			<HeldButton busy onConfirm={act_} summary="84 euro">
				Pay
			</HeldButton>
			<Folded busy onUndo={act_}>
				Sent
			</Folded>
			<Notice tone="warning" action={{ label: "Retry", onAct: act_, busy: true }}>
				Changed
			</Notice>
		</>,
	);
	for (const name of ["Send", "Dismiss", "Pay", "Undo", "Retry"]) {
		const button = screen.getByRole("button", { name });
		button.focus();
		expect(document.activeElement).toBe(button);
		expect(button.getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(button, { detail: 0 });
		fireEvent.keyDown(button, { key: "Enter" });
		wait(HOLD_MS);
		fireEvent.click(button, { detail: 0 });
	}
	expect(act_).not.toHaveBeenCalled();
});

test("a click of a mouse or a finger pays nothing", () => {
	const { paid, button } = pay();
	fireEvent.click(button, { detail: 1 });
	fireEvent.click(button, { detail: 1 });
	expect(paid).not.toHaveBeenCalled();
});

const quiet = { listening: false, start: () => {}, stop: () => {} };
function Writing({ onSend, talk = quiet, clears }: { onSend(): void; talk?: typeof quiet; clears?: boolean }) {
	const [value, setValue] = useState("");
	const send = () => {
		onSend();
		if (clears) setValue("");
	};
	return <MessageField label="Message" value={value} onChange={setValue} onSend={send} talk={talk} />;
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
	const face = { colour: "blue", character: "owl" } as const;
	const { rerender } = render(<Face look={face} name="Ada" state="waiting" />);
	expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Ada, Waiting for you");
	rerender(
		<LanguageContext value="it">
			<Face look={face} name="Ada" state="stopped" />
		</LanguageContext>,
	);
	expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Ada, Fermato");
});

test("undo is offered only where it is true", () => {
	const undo = vi.fn();
	const { rerender } = render(<Folded onUndo={undo}>Sent</Folded>);
	fireEvent.click(screen.getByRole("button", { name: "Undo" }));
	expect(undo).toHaveBeenCalledTimes(1);
	rerender(<Folded>Paid</Folded>);
	expect(screen.queryByRole("button")).toBeNull();
});

test("Enter that ends a composition in Safari does not send", () => {
	const sent = vi.fn();
	render(<MessageField label="Message" value="ni" onChange={() => {}} onSend={sent} />);
	fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", keyCode: 229 });
	expect(sent).not.toHaveBeenCalled();
});

test("a second tap where Send was does not start the microphone", () => {
	const start = vi.fn();
	const talk = { listening: false, start, stop: vi.fn() };
	render(<Writing onSend={() => {}} talk={talk} clears />);
	fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ciao" } });
	const send = screen.getByRole("button", { name: "Send" });
	fireEvent.click(send, { detail: 1 });
	fireEvent.click(send, { detail: 2 });
	expect(start).not.toHaveBeenCalled();
});

function Talking({ heard }: { heard: string[] }) {
	const [listening, setListening] = useState(false);
	const talk = {
		listening,
		start: () => {
			heard.push("start");
			setListening(true);
		},
		stop: (send: boolean) => {
			heard.push(send ? "send" : "read");
			setListening(false);
		},
	};
	return <MessageField label="Message" value="" onChange={() => {}} onSend={() => {}} talk={talk} />;
}

test("the microphone held sends on release, a tap leaves the text to be read", () => {
	vi.useFakeTimers();
	const heard: string[] = [];
	render(<Talking heard={heard} />);
	const mic = () => screen.getByRole("button", { name: /Talk|Stop/ });
	const press = (ms: number) => {
		fireEvent.pointerDown(mic(), { button: 0, width: 20, height: 20 });
		wait(ms);
		fireEvent.pointerUp(mic());
		fireEvent.click(mic(), { detail: 1 });
	};
	press(900);
	expect(heard).toEqual(["start", "send"]);
	press(100);
	expect(heard).toEqual(["start", "send", "start"]);
	press(100);
	expect(heard).toEqual(["start", "send", "start", "read"]);
	// From the keyboard, which only clicks.
	fireEvent.click(mic(), { detail: 0 });
	fireEvent.click(mic(), { detail: 0 });
	expect(heard.slice(4)).toEqual(["start", "read"]);
	// Sliding away never sends.
	vi.spyOn(mic(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 44, 44));
	fireEvent.pointerDown(mic(), { button: 0, width: 20, height: 20 });
	wait(900);
	fireEvent.pointerMove(mic(), { clientX: 200, clientY: 200 });
	fireEvent.pointerUp(mic());
	fireEvent.click(mic(), { detail: 1 });
	expect(heard.slice(6)).toEqual(["start", "read"]);
});

test("a screen can reach the fields: focus them, take keys, switch them off", () => {
	const sent = vi.fn();
	const field = createRef<HTMLInputElement | HTMLTextAreaElement>();
	const message = createRef<HTMLTextAreaElement>();
	const { rerender } = render(
		<>
			<Field label="Code" value="" onChange={() => {}} ref={field} inputMode="numeric" required />
			<MessageField
				label="Message"
				value="@ad"
				onChange={() => {}}
				onSend={sent}
				ref={message}
				onKeyDown={(event) => event.preventDefault()}
			/>
		</>,
	);
	const code = screen.getByRole("textbox", { name: "Code" });
	expect([field.current, code.getAttribute("inputmode"), code.hasAttribute("required")]).toEqual([
		code,
		"numeric",
		true,
	]);
	const writing = screen.getByRole("textbox", { name: "Message" });
	expect(message.current).toBe(writing);
	// A menu of names that is open takes Enter for itself.
	fireEvent.keyDown(writing, { key: "Enter" });
	expect(sent).not.toHaveBeenCalled();

	rerender(<MessageField label="Message" value="Ciao" onChange={() => {}} onSend={sent} busy />);
	fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
	expect(sent).not.toHaveBeenCalled();
	rerender(<MessageField label="Message" value="Ciao" onChange={() => {}} onSend={sent} disabled />);
	expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
	expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
});

test("a dialog puts the focus where the screen asks", () => {
	render(
		<Dialog open onClose={() => {}} title="Name the agent">
			<input aria-label="Name" data-autofocus="" />
		</Dialog>,
	);
	expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" }));
});

test("a selection dragged out of a dialog does not close it, a tap outside does", () => {
	const close = vi.fn();
	render(
		<Dialog open onClose={close} title="Name the agent">
			<input aria-label="Name" />
		</Dialog>,
	);
	const dialog = screen.getByRole("dialog");
	fireEvent.pointerDown(screen.getByRole("textbox"));
	// Released outside, the browser gives the click to what holds both ends.
	fireEvent.click(dialog);
	expect(close).not.toHaveBeenCalled();
	fireEvent.pointerDown(dialog);
	fireEvent.click(dialog);
	expect(close).toHaveBeenCalledTimes(1);
});

test("the action of a row is a button of its own, not one inside another", () => {
	const open = vi.fn();
	const stop = vi.fn();
	render(
		<List label="Work">
			<Row title="Photos" onOpen={open} trailing={<IconButton icon="close" label="Stop" onClick={stop} />} />
		</List>,
	);
	const action = screen.getByRole("button", { name: "Stop" });
	expect(action.parentElement?.closest("button")).toBeNull();
	fireEvent.click(action);
	expect([stop.mock.calls.length, open.mock.calls.length]).toEqual([1, 0]);
	// Safari forgets that a list without bullets is a list, unless told.
	expect(screen.getByRole("list").getAttribute("role")).toBe("list");
});

test("a choice that is locked is shown and cannot be taken", () => {
	const taken = vi.fn();
	render(
		<Menu
			label="Where"
			trigger={(button) => <Button {...button}>Where</Button>}
			items={[
				{ id: "here", label: "Here", checked: true, onSelect: () => {} },
				{ id: "cloud", label: "Cloud", disabled: true, checked: false, onSelect: taken },
			]}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Where" }));
	const [here, cloud] = screen.getAllByRole("menuitemradio");
	expect(cloud?.getAttribute("aria-disabled")).toBe("true");
	fireEvent.click(cloud as HTMLElement);
	expect(taken).not.toHaveBeenCalled();
	expect(screen.getByRole("menu")).toBeTruthy();
	// The chosen one and the locked one each have a sign, not only a shade.
	expect(here?.querySelector("svg")).not.toBeNull();
	expect(cloud?.querySelector("svg")).not.toBeNull();
});

test("a count that went wrong says so without its colour", () => {
	render(
		<Tabs
			label="Sides"
			tabs={[
				{ value: "tests", label: "Tests", count: 1, alert: true },
				{ value: "review", label: "Review", count: 1 },
			]}
			value="tests"
			onChange={() => {}}
		>
			x
		</Tabs>,
	);
	const [failed, waiting] = screen.getAllByRole("tab");
	expect([failed?.textContent, waiting?.textContent]).toEqual(["Testsproblem1", "Review1"]);
	expect(failed?.querySelector("svg")).not.toBeNull();
});

test("what is on a screen is not announced by itself; the screen says what is news", () => {
	vi.useFakeTimers();
	render(
		<>
			<Folded>Sent</Folded>
			<Notice tone="danger">Broken</Notice>
			<EmptyState title="Not sent" failed>
				The site did not answer
			</EmptyState>
		</>,
	);
	expect([screen.queryByRole("status"), screen.queryByRole("alert")]).toEqual([null, null]);
	announce("Sent");
	wait(1000);
	announce("Paid");
	wait(1000);
	expect(screen.getAllByRole("status").map((region) => region.textContent)).toEqual(["Paid"]);
	// A result that arrives with a wait takes nothing from it; of two pieces of news the later one counts.
	announce("One account");
	announce("Two accounts");
	announce("Checking", true);
	wait(1000);
	expect(screen.getByRole("status").textContent).toBe("Two accounts Checking");
});

test("a panel that was just done takes the focus its button had", () => {
	render(<Folded takeFocus>Sent</Folded>);
	expect(document.activeElement).not.toBe(document.body);
	expect(document.activeElement?.textContent).toBe("Sent");
});

test("each of the sixteen is drawn with two eyes, and shut eyes to blink with below the largest size", () => {
	for (const character of CHARACTERS)
		for (const size of ["small", "medium", "large", "hero"] as const) {
			const { container, unmount } = render(<Face look={{ colour: "blue", character }} size={size} />);
			expect(container.querySelectorAll(".eye .sclera").length, character).toBe(2);
			expect(container.querySelectorAll(".lash").length, character).toBe(size === "hero" ? 2 : 4);
			unmount();
		}
});

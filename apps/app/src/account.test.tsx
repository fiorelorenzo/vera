/* When an account is proposed to somebody who has none, once something makes one. */
import type { Account } from "@vera/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { AccountOffer, AccountWay } from "./account";

const nobody = { id: "luca", name: "Luca Ferri", email: "", passkeys: 0, outside: null } as unknown as Account;
const without = { settings: "No account. Everything stays on this Mac", devices: "you need an account" };

/** Drawn as a screen that is opened anew: what it says, and a press of one of its buttons. */
async function opened(moment: "settings" | "devices" | "days", make: (() => void) | null, me = nobody) {
	const at = document.body.appendChild(document.createElement("div"));
	const root = createRoot(at);
	await act(async () =>
		root.render(
			<AccountWay value={make}>
				<AccountOffer me={me} moment={moment} />
			</AccountWay>,
		),
	);
	const said = at.textContent ?? "";
	const press = (name: string) =>
		act(async () => {
			[...at.querySelectorAll("button")].find((button) => button.textContent === name)?.click();
		});
	const close = () => {
		act(() => root.unmount());
		at.remove();
	};
	return { said, press, close, text: () => at.textContent ?? "" };
}

afterEach(() => {
	localStorage.clear();
	vi.useRealTimers();
});

test("with nothing that makes one, no button asks for an account", async () => {
	for (const moment of ["settings", "devices"] as const) {
		const screen = await opened(moment, null);
		expect(screen.said).toContain(without[moment]);
		expect(screen.said).not.toMatch(/Create account|Later/);
		screen.close();
	}
	const days = await opened("days", null);
	expect(days.said).toBe("");
	days.close();
});

test("where another device is looked for it is proposed once, and settings always have it", async () => {
	const make = vi.fn();
	const first = await opened("devices", make);
	await first.press("Create account");
	expect(make).toHaveBeenCalledOnce();
	await first.press("Later");
	expect(first.text()).not.toContain("Create account");
	first.close();
	const again = await opened("devices", make);
	expect(again.said).not.toMatch(/Create account|Later/);
	expect(again.said).toContain(without.devices);
	again.close();
	const settings = await opened("settings", make);
	expect(settings.said).toContain("Create account");
	expect(settings.said).not.toContain("Later");
	settings.close();
});

test("after the first days of use it is proposed, and not before", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
	const early = await opened("days", () => {});
	expect(early.said).toBe("");
	early.close();
	vi.setSystemTime(new Date("2027-01-04T11:00:00Z"));
	const later = await opened("days", () => {});
	expect(later.said).toContain("Create account");
	await later.press("Later");
	later.close();
	const after = await opened("days", () => {});
	expect(after.said).toBe("");
	after.close();
});

test("somebody with an account is proposed none", async () => {
	const screen = await opened("settings", () => {}, { ...nobody, passkeys: 1 });
	expect(screen.said).toBe("");
	screen.close();
});

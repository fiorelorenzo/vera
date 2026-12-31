import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App";

const about = vi.hoisted(() => vi.fn());
vi.mock("@vera/client", () => ({ about }));
afterEach(cleanup);

test("the first screen says when the core of the app does not answer", async () => {
	about.mockResolvedValueOnce({ version: "1.2.3", protocol: 1 });
	render(<App />);
	expect(await screen.findByText("Version 1.2.3")).toBeTruthy();
	cleanup();
	about.mockRejectedValueOnce(new Error("no core"));
	render(<App />);
	expect((await screen.findByRole("alert")).textContent).toBe("The core of the app does not answer");
});

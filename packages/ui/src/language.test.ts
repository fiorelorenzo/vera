import { expect, test } from "vitest";
import { languageOf } from "./language";

test("the first language the product speaks wins", () => {
	expect(languageOf(["it-CH", "en"])).toBe("it");
	expect(languageOf(["de-DE", "IT"])).toBe("it");
	expect(languageOf(["de-DE", "fr"])).toBe("en");
	expect(languageOf([])).toBe("en");
});

// The vendors a person account (in a team, not in the installation) brings a key for: the product's own short list, never a provider of the tenant file,
// and at the vendor's own address (no `baseURL`, no credential of the installation). The head keeps the same list with the addresses
// (`packages/api/src/utils/ownVendors.ts`), and `own-vendors.test.mjs` holds the two equal.
export const OWN_VENDORS = Object.freeze([
  { id: "vendor-anthropic", kind: "anthropic", label: "Anthropic", models: [{ id: "claude-opus-5" }, { id: "claude-sonnet-5" }, { id: "claude-haiku-4-5" }] },
  { id: "vendor-openai", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5.6" }, { id: "gpt-5.6-terra" }, { id: "gpt-5.6-luna" }] },
  { id: "vendor-google", kind: "google", label: "Google", models: [{ id: "gemini-3.1-pro-preview" }, { id: "gemini-3.5-flash" }, { id: "gemini-3.5-flash-lite" }] },
]);

/** A provider id of the product's list, which the tenant file may not use. */
export const VENDOR_PREFIX = "vendor-";

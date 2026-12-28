/**
 * TENANT-ONLY. The vendors a person account brings a key for: the product's own short list, at each vendor's own address. Nothing of the
 * installation is read for them: no provider of the tenant file, no proxy or base URL, no header, no Vertex or Azure. The Settings service
 * keeps the same list (`src/providers/own-vendors.mjs`, held equal by its test). Keyed by the head's built-in endpoint.
 */
export const OWN_VENDORS: Readonly<
  Record<string, { providerId: string; url: string; models: readonly string[] }>
> = {
  anthropic: {
    providerId: 'vendor-anthropic',
    url: 'https://api.anthropic.com',
    models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
  },
  openAI: {
    providerId: 'vendor-openai',
    url: 'https://api.openai.com/v1',
    models: ['gpt-5.6', 'gpt-5.6-terra', 'gpt-5.6-luna'],
  },
  google: {
    providerId: 'vendor-google',
    url: 'https://generativelanguage.googleapis.com',
    models: ['gemini-3.1-pro-preview', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'],
  },
};

/** The vendor's provider id for `model` on `endpoint`; undefined for any other endpoint or model. */
export function ownVendorOf(endpoint: string, model: string | undefined): string | undefined {
  const vendor = Object.getOwnPropertyDescriptor(OWN_VENDORS, endpoint)?.value as
    | (typeof OWN_VENDORS)[string]
    | undefined;
  if (vendor == null || (model != null && !vendor.models.includes(model))) {
    return undefined;
  }
  return vendor.providerId;
}

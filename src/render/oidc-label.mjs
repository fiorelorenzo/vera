// The text on the head's company sign-in button, in the tenant's default language. The head shows one label (`OPENID_BUTTON_LABEL`, read by `/api/config`), so
// there is one string, not a map: `auth.label` when the tenant wrote one, else "Sign in with Google" (the provider's name) in the language of `locale.default`.
// A language this table does not carry falls back to English.
import { normalizeClientLocale } from "./client-locales.mjs";

const PROVIDER_NAME = { google: "Google", entra: "Microsoft" };

/** "Sign in with <provider>" and "Sign in with your company account" (the one name a generic provider has), by the head's language code. */
const TEXT = {
  en: { withProvider: (name) => `Sign in with ${name}`, company: "Sign in with your company account" },
  it: { withProvider: (name) => `Accedi con ${name}`, company: "Accedi con l'account aziendale" },
  de: { withProvider: (name) => `Mit ${name} anmelden`, company: "Mit dem Firmenkonto anmelden" },
  fr: { withProvider: (name) => `Se connecter avec ${name}`, company: "Se connecter avec le compte de l'entreprise" },
  es: { withProvider: (name) => `Iniciar sesión con ${name}`, company: "Iniciar sesión con la cuenta de la empresa" },
  "pt-BR": { withProvider: (name) => `Entrar com ${name}`, company: "Entrar com a conta da empresa" },
  "pt-PT": { withProvider: (name) => `Iniciar sessão com ${name}`, company: "Iniciar sessão com a conta da empresa" },
  nl: { withProvider: (name) => `Inloggen met ${name}`, company: "Inloggen met je bedrijfsaccount" },
};

/**
 * @param {{ auth: { kind: string, provider?: string, label?: string }, locale: { default: string } }} tenant an `oidc` tenant
 * @returns {string}
 */
export function oidcButtonLabel(tenant) {
  if (tenant.auth.label) return tenant.auth.label;
  const text = TEXT[normalizeClientLocale(tenant.locale.default)] ?? TEXT.en;
  const name = PROVIDER_NAME[tenant.auth.provider];
  return name ? text.withProvider(name) : text.company;
}

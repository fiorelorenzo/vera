// The loopback port of the live browser service (`packages/browser-guard/live-server.mjs`,
// `assistant-browser-live.service`, `features.browserPanel`). One number, read by the unit renderer, the head's env
// render and the service itself, so the three never disagree. The service listens on 127.0.0.1 only.
export const BROWSER_LIVE_PORT = 8326;

// What the live browser panel never photographs, whatever a tenant writes (`tenant.yaml`'s `browserPanel:` block adds
// to these, it never removes one). A host pattern is a lower-case host with `*` standing for any run of characters
// (`*.example.com` is a subdomain, `vault.*` any host starting with `vault.`). The list is the product's, so a tenant
// that offers the panel starts with the walls a picture of a logged-in Chrome must not cross: password managers, banks
// and payment dashboards, account and security pages, and the pages that pair a session with a QR code (whoever holds
// the stream could scan one and take the session over).
export const DEFAULT_NEVER_PICTURE_HOSTS = Object.freeze([
  // Password managers.
  "vault.*", "*.vaultwarden.*", "vaultwarden.*", "bitwarden.com", "*.bitwarden.com", "bitwarden.eu", "*.bitwarden.eu",
  "1password.com", "*.1password.com", "1password.eu", "*.1password.eu", "lastpass.com", "*.lastpass.com",
  "dashlane.com", "*.dashlane.com", "keepersecurity.com", "*.keepersecurity.com", "proton.me", "*.proton.me",
  // Banking and payments.
  "*bank*", "*banca*", "*banking*", "paypal.com", "*.paypal.com", "*.stripe.com", "stripe.com", "*.adyen.com",
  "adyen.com", "*.braintreegateway.com", "*.nexi.it", "nexi.it", "*.nexigroup.com", "*.revolut.com", "revolut.com",
  "*.wise.com", "wise.com", "*.n26.com", "n26.com", "*.poste.it", "poste.it", "*.fineco.it", "*.intesasanpaolo.com",
  "*.unicredit.it", "*.bper.it", "*.bancobpm.it", "*.satispay.com", "satispay.com",
  // Account and security pages.
  "accounts.google.com", "myaccount.google.com", "appleid.apple.com", "idmsa.apple.com", "account.apple.com",
  "login.microsoftonline.com", "login.live.com", "account.microsoft.com", "login.microsoft.com",
  // Pairing pages: a QR code in the stream is a session takeover.
  "web.whatsapp.com", "web.telegram.org", "webk.telegram.org", "webz.telegram.org", "web.signal.org",
  // AWS sign-in confirmation and device-code pages (LOR-746): the page shows the verification code a developer tool uses to take
  // over the session, and the IAM Identity Center portal (`*.awsapps.com`) is where that code is entered. The device-code pages of
  // other CLIs live on a path of a host that serves ordinary pages (`github.com/login/device`), which a host list cannot name.
  "signin.aws.amazon.com", "*.signin.aws.amazon.com", "device.sso.*.amazonaws.com", "*.awsapps.com",
]);

/** Words that, in a tab's title or path, make it a vault page whatever its host is. */
export const DEFAULT_NEVER_PICTURE_WORDS = Object.freeze(["vault"]);

/** A host pattern as the schema accepts it: lower-case letters, digits, dots, hyphens and `*`. */
export const HOST_PATTERN = /^[a-z0-9*.-]{1,100}$/;

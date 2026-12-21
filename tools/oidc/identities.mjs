// The people the provider double knows, by the `as` name the proof gives at its "login page" (`idp-double.mjs`). The addresses are the ones
// `tenant.oidc.yaml` lists or leaves out; `ada` and `ada-moved` are one person (one `sub`) whose address changed at the provider.
export const DOMAIN = "acme.example.test";

export const IDENTITIES = {
  owner: { sub: "sub-owner", email: `owner@${DOMAIN}`, name: "Owen Owner" },
  ada: { sub: "sub-ada", email: `ada@${DOMAIN}`, name: "Ada Member" },
  "ada-moved": { sub: "sub-ada", email: `ada.moved@${DOMAIN}`, name: "Ada Member" },
  bob: { sub: "sub-bob", email: `bob@${DOMAIN}`, name: "Bob Member" },
  eve: { sub: "sub-eve", email: `eve@${DOMAIN}`, name: "Eve Member" },
  mallory: { sub: "sub-mallory", email: `mallory@${DOMAIN}`, name: "Mallory Unlisted" },
  zed: { sub: "sub-zed", email: "zed@other.example.test", name: "Zed Outsider" },
  // The provider says the address is not verified: the head refuses it whatever the roster says (`OPENID_STRICT_EMAIL`).
  unverified: { sub: "sub-unverified", email: `unverified@${DOMAIN}`, email_verified: false, name: "Not Verified" },
};

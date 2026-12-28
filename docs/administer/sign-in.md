<!-- reference: English only -->

# Company sign-in

An installation signs its people in in one of two ways, chosen by `auth.kind` ([tenants.md](../self-host/tenants.md), "`auth`"): `email-only`, where an administrator gives each person a link and they choose a password ([multi-user.md](multi-user.md)), or `oidc`, where people sign in through their company's identity provider and have no password in Vera. This page is `oidc`: what it does, how to set each provider up, how to install with it, how to change an installation to it and what it leaves out.

An installation has one provider (the head runs one OpenID Connect provider at a time). `provider` is `google`, `entra` (Microsoft Entra ID) or `generic` (any provider that speaks OpenID Connect and has an https address: Okta, Keycloak, Authentik).

```yaml
auth:
  kind: oidc
  provider: google                    # google | entra | generic
  allowedDomains: [example.com]       # the email domains that may sign in, at least one
  # joinPolicy: roster                 roster (default) | domain: who of those domains may join, see "Who may join"
  # issuer: https://idp.example.com/realms/acme    generic only
  # tenantId: 00000000-0000-0000-0000-000000000000  entra only: the directory (tenant) id, a GUID
  # label: Accedi con Google          the button's text; unset, "Sign in with Google" in the head's default language
  # emailClaim: email                 unset, the head reads email, then preferred_username, then upn; set, a login without that claim is refused
credentials:
  OIDC_CLIENT_ID: oidc-client-id.secret
  OIDC_CLIENT_SECRET: oidc-client-secret.secret
  OPENID_SESSION_SECRET: openid-session-secret.secret
```

## What it renders

The head configures OpenID only when a client id, a client secret, an issuer, a scope and a session secret are all set, and shows its button under the same condition. `veractl render` writes them from the tenant: `OPENID_ISSUER` (Google's, `https://login.microsoftonline.com/<tenantId>/v2.0`, or the generic provider's address), `OPENID_SCOPE=openid profile email`, `OPENID_CALLBACK_URL=/oauth/openid/callback`, `OPENID_BUTTON_LABEL` (and `OPENID_EMAIL_CLAIM` when `emailClaim` is set) into `librechat.env`, and the client id and secret as `OPENID_CLIENT_ID` and `OPENID_CLIENT_SECRET` into `secrets.env`, with `OPENID_SESSION_SECRET`, a random key the installer makes (and `render` makes when its file is missing, so an installation changed by editing its tenant file gets one). `registration.allowedDomains` in `librechat.yaml` is `allowedDomains`. The email form is hidden (`ALLOW_EMAIL_LOGIN=false`) and social sign-in and registration are on, so a person's first sign-in makes their account.

The button reads "Sign in with Google" (or Microsoft, or "Sign in with your company account" for a generic provider) in the head's default language (`locale.default`; English, Italian, German, French, Spanish, Portuguese and Dutch have a text, any other language falls back to English), unless `label` says otherwise. The head shows one label, so `label` is a plain string, not one per language.

## Who may join

`auth.joinPolicy` says which addresses of `allowedDomains` get an account at their first sign-in:

- **`roster`** (the default, and what `veractl install` writes): an address may sign in only when a role lists it in `roles[].members`, or it is the owner (`access.owner`), or an administrator invited it (and a role still lists it). Any other address of the domain is turned back at the sign-in with a message that tells them to ask the administrator: "This address is not on the list for this installation. Ask the administrator to add you." Nothing is created for it. A company of 400 addresses gets the people someone added, not 400 members.
- **`domain`**: every address of `allowedDomains` gets an account at its first sign-in as `access.member`, as before. Pick it when the whole company is meant to use the installation.

To add a person under `roster`, use People and roles, "Add person": the same steps as for a password installation (email, role, what will change), with no link at the end, because there is no password to set. Once the change is applied (a render: the head is recreated, about three minutes, answering meanwhile; Vera also records the address as added again, which lifts a past "Remove access") the person signs in with the button and is created in their role; until then their row says "Waiting for first sign-in". Vera sends them nothing: tell them to open the sign-in page. Taking an address out of every role under `roster` stops it from signing in again; to end the sessions it already has, use "Remove access" ([multi-user.md](multi-user.md), "Ending a person's access").

An installation of `auth.kind: oidc` that names no `joinPolicy` is `roster`. The installer accepts `--join-policy domain` to choose the other.

## Three kinds of account

- **A person** signs in through the provider and has no password. Their account is made at their first sign-in, in the role the tenant file gives their address (`access.owner`, `roles[].members`, else `access.member`). Under `joinPolicy: roster` (the default) an address is let in only when a role lists it or it is the owner; under `domain` any address of `allowedDomains` is. An address outside `allowedDomains` is refused unless an administrator invited it and a role lists it.
- **The sync account** is how the installation's own work signs in: the agent sync, the role sync, the cost audit and every apply from Settings go over the head's HTTP API and need a session, which only a password gives. It is a local ADMIN account, `vera-sync@<tenant domain>`, with a random password kept in `librechat-login` in the tenant's credentials directory (read by the syncs, never in a roster, never printed). Company sign-in renders `ALLOW_EMAIL_LOGIN_OVERRIDE=true`, which lets the head's password route answer for an account that has a password: this one. A person's account has none, so the route is closed to them. The password is rotated by deleting `librechat-login` and running `veractl auth sync-account`, which ends the old password's sessions, passkeys and access tokens the way a password reset does. `veractl up` and `veractl doctor` (the `openid-accounts` row) fail, naming them, while any other password account is left in the head, because the password route is open to every account that has a password.
- **The owner** is a person: they sign in through the provider like everyone else. Until they do there is no account to bind, and after it `veractl auth bind-owner` (which `veractl up` runs for a tenant whose `access.ownerUserId` is not set; it binds only an account the provider has claimed, one that was made by the owner's sign-in through the provider, and refuses when the tenant already names another id) makes them an administrator of the head, whose own role records follow `user.role`, and records their id as `access.ownerUserId` and in the inbox sender that delivers to them, so what was recorded before they had an id is theirs. Commit the changed `tenant.yaml` in your tenants repository.

## Setting a provider up

In each, the OAuth client is a **web application** (a confidential client with a secret) that uses the authorization code flow, and its one redirect address is `https://<domain>/oauth/openid/callback` (`veractl doctor` prints it in its `openid` row). The head trusts the email the provider says: a person who can set their own email at the provider can sign in as anyone, so the provider must not let people edit it.

### Google (Workspace)

1. In the Google Cloud console, in a project of the company's own, open APIs and services, OAuth consent screen. Choose the **Internal** user type: only accounts of the company's Workspace can sign in, and the app needs no verification by Google.
2. Credentials, create an OAuth client ID of type **Web application**. Under authorised redirect URIs add the redirect address above.
3. Put the client id and the client secret in the two credential files and `auth: { kind: oidc, provider: google, allowedDomains: [<the Workspace domain>] }` in the tenant. Google needs no `issuer`.

A personal Google account whose address is on the allowed domain is not a Workspace account: the Internal consent screen is what keeps those out, `allowedDomains` only compares the address.

### Microsoft Entra ID

1. In the Entra admin centre, App registrations, New registration. Supported account types: this organisational directory only. Redirect URI: platform **Web**, the redirect address above.
2. Certificates and secrets, New client secret. Copy the **value** (not the secret id) into the secret file. A secret expires (at most 24 months): make the next one before it does, because the head cannot tell, only a sign-in fails.
3. Token configuration, add the optional claim `email` to the ID token. Without it the head falls back to `preferred_username` and `upn`, which is the sign-in name and may not be the mailbox address a roster lists; if the claim holds the right address under another name, set `emailClaim` (a login without that claim is then refused).
4. In the tenant: `provider: entra`, `tenantId` the directory (tenant) id from the app's overview (the GUID: a domain is refused, because Entra's discovery document names the GUID as its issuer and the head refuses a provider that names another), `allowedDomains` the email domains.
5. To let in only the members of a group: Token configuration, add the groups claim, choose "Groups assigned to the application", and assign the group to the application (Enterprise applications, Users and groups). Set `requiredGroup` to the group's object id. A person in more than about 200 groups gets no list in the token unless only assigned groups are sent.

What the preset does besides the issuer: it reads the `email` claim (set `emailClaim` for another); it asks for `offline_access` and keeps the provider's tokens (`OPENID_REUSE_TOKENS`), renewing them at Entra at most 15 minutes after the last time, so an account that is disabled or deleted there loses its session within that; and it keeps the sessions, encrypted, in the installation's MongoDB (`SESSION_STORE=mongo`), so a restart or an update signs nobody out. Redis was not added for this: Mongo is already there, and a session is one small document. Removing a person from the group stops their next sign-in, not the session they hold: use "Remove access" for that. `veractl doctor` asks Entra whether it still takes the client secret.

### SharePoint files

A company on Microsoft 365 may let people attach files from SharePoint and OneDrive. It is off unless the tenant asks:

```yaml
documents:
  sharepoint:
    url: https://example.sharepoint.com   # the company's SharePoint address, no path
```

It needs `auth.provider: entra`; the loader refuses it otherwise. In the same app registration:

1. Expose an API: set the Application ID URI to `api://<client id>` and add a scope named `access_as_user`.
2. API permissions, delegated: that `access_as_user` scope; SharePoint `AllSites.Read`; Microsoft Graph `Files.Read.All` and `User.Read`. Then "Grant admin consent". The head hands a browser a token for those two picker scopes only, and none when the picker is off.
3. `veractl up`. People sign in again (the sign-in now asks for the new scope), and `veractl doctor` has a `sharepoint` row: the address belongs to the directory of `auth.tenantId`. Whether the permissions and the consent are right only a sign-in shows.

The attach menu then offers "From SharePoint" to people who signed in with Microsoft, never to an account with its own password. The person picks in SharePoint's own picker, their browser downloads the file from Microsoft and uploads it like any other, so the head's upload limits apply and SharePoint's permissions decide what they can see. What is rendered: `ENABLE_SHAREPOINT_FILEPICKER`, `SHAREPOINT_BASE_URL`, the two read-only scopes and `OPENID_ON_BEHALF_FLOW_FOR_USERINFO_REQUIRED` into `librechat.env`, and `OPENID_SCOPE` with `api://<client id>/access_as_user` into `secrets.env`. No frame source is rendered for the content security policy: Vera does not turn that policy on, and the head's default already frames any https address.

It has been run against a double of the picker and of Microsoft's answers, not against a real tenant.

### Another provider (Okta, Keycloak, Authentik, ...)

1. Make a confidential OpenID Connect client for the authorization code flow, with the redirect address above and the scopes `openid`, `profile` and `email`.
2. `provider: generic` and `issuer` the address the provider's discovery document is under (`<issuer>/.well-known/openid-configuration`): Keycloak `https://host/realms/<realm>`, Okta `https://<org>.okta.com` or `.../oauth2/default`, Authentik `https://host/application/o/<slug>/`. The head refuses a provider whose document names another issuer than the one it was asked, so copy it exactly; `veractl doctor` compares them. The issuer must be https.
3. The provider must verify the emails it asserts and not let people change them. The head refuses a login whose token or userinfo says `email_verified` is false (`OPENID_STRICT_EMAIL`), but a provider that sends no such claim is trusted on its word. Where people can edit their `email`, pin a claim they cannot with `emailClaim`: the head then refuses a login that lacks it instead of reading `email`, `preferred_username` or `upn`.

## Installing with it

```
./install.sh --domain vera.example.com --admin-email owner@example.com \
  --auth oidc --oidc-provider google --allowed-domain example.com \
  --oidc-client-id-file ./client-id --oidc-client-secret-file ./client-secret
```

The options are in [install.md](../self-host/install.md). The installer makes the credentials (the session secret included) and renders; makes the sync account (the first account of an empty head); then runs `veractl up`, which syncs with it. It makes no password admin: it prints where to sign in and what to run after the owner has. The OAuth client is needed to sign in, not to install: if the two files are not given they are left to Settings (a placeholder is stored, the head starts, the button fails at the provider until they are set).

## Changing an installation to it

1. Edit the tenant: the `auth` block above and the three credentials (put the OAuth client's id and secret in the files they name; the session secret is made at the next render). An installation that had `auth.kind: google-sso` renames `GOOGLE_OIDC_CLIENT_ID` and `GOOGLE_OIDC_CLIENT_SECRET` to `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (the files stay) and writes `allowedDomains` as a list; the loader says so when it meets the old names.
2. `veractl auth sync-account --tenant <id>`: makes the account the syncs will use and records its login. The head is still on password sign-in, so the owner's session is unaffected.
3. `veractl auth link-accounts --tenant <id>` (with `--dry-run` it lists): the password accounts become the provider's, with their data, so a person's first sign-in through the provider finds theirs by its email (as a password account it would be refused, because the provider's sign-in refuses an address held by another kind). It refuses unless the sync account signs in first, so the installation cannot be left without one. A person who had a password has none afterwards, and their sessions, passkeys and access tokens end. The agents belong to whoever the last sync signed in as (the head lets only an agent's author edit it, an administrator included): the sync account takes them over in the same step, so `veractl up` can write them. A converted account stays unclaimed, with its role and data, until its person signs in through the provider, so a person who has left should be deleted in the head before the conversion rather than converted. The check runs after the head restarts, on `veractl up`, `veractl apply --class render` (so a Settings change that renders) and `veractl restore`, so a half-converted installation fails those commands until `link-accounts` is run. When guests with passwords exist they will need an exemption from it. Only an agent an account being converted wrote is handed over (a dry run lists them), never another agent whose id was named.
4. `veractl up --tenant <id>`: renders company sign-in and rolls the head.
5. The owner signs in through the button; `veractl auth bind-owner --tenant <id>` (or the next `veractl up`) binds them.

Going back to `email-only` is not automated: accounts that signed in through the provider have no password, and an administrator's reset link is refused for them.

## From Settings

Settings, Sign-in (`features.settings`) shows the method, the redirect address to register, the client id, the allowed domains and who may join. Everyone who holds `settings.read` sees it; **only the owner** (`access.owner`) changes or tests it, and only the owner sees the client. The client secret is written to the vault and never read back. The session secret is not shown or changed.

**Test sign-in** opens the provider in a window with the values on the page, saved or not, and shows what it answered: the address, the name, whether the provider says the address is verified, whether its domain is one of the allowed ones and whether the person is in a role (and, under Entra with `requiredGroup`, whether they are in the group). It signs nobody in and makes no account or session, and a typed secret is kept in the Settings service's memory only, for the few minutes the test lasts.

How it works (`src/services/settings/sign-in.mjs`): the authorization code flow with `state`, `nonce` and PKCE on the **same redirect address** as a sign-in, so nothing more is registered at the provider. The `state` starts with `vera-test.`; the head hands such a callback to the Settings service before its own sign-in sees it (`api/server/services/tenantSignInTest.js`). A test is bound to the browser that started it (a random value in an HttpOnly cookie of the callback's path), is used once and lasts five minutes; a restart of the service forgets it. The head takes thirty test callbacks per address in ten minutes, counted apart from sign-ins.

**Saving.** A new client id or secret is saved only after a test passed with exactly those values, by the same person, in the last fifteen minutes; anywhere else the service refuses it (422). After any change of how people sign in is applied, the doctor's `openid` row is run; when it fails, or the change could not be applied, the earlier allowed domains, join policy and client are put back and applied again, and everything else that same save changed in the configuration is undone with them. Nobody is signed out by it. History records the change and its undo; the audit trail records `sign_in.reverted` with the reason. The values to put back are held in memory: a Settings service stopped in the middle of an apply does not put them back.

## Proving it

`node tools/oidc-proof.mjs` (the nightly's `image` lane runs it, about two minutes after the image is built) is the only check that company sign-in works through the head's real OpenID strategy: the boot job turns email login on to avoid the provider, and the render tests read text. It boots the head with company sign-in rendered as an installation renders it, against a provider double (`tools/oidc/idp-double.mjs`) that serves the authorization code flow of a confidential client over https on the head's own loopback (its certificate is made for the run and is the one extra authority the head trusts). The double knows a few invented people (`tools/oidc/identities.mjs`) and the proof picks who signs in at its "login page" with one query parameter, so every verdict is the head's: discovery, state, the code exchange, the ID token's signature, issuer and audience, the userinfo call, `allowedDomains`, the roster and the ended-access mark.

It asserts that the head offers the button and no password form; that the owner and a listed person sign in and get an account of the provider's; that an address of the domain no role lists is turned back with the roster's message and no account is made; that an address on no allowed domain and one the provider says is unverified are turned back with the generic message; that a person whose access the owner ended (through the head's own `end-access` route, a Settings stand-in answering the roster change) is refused at the next sign-in with the generic message and their token stops, and so is an address ended before it ever signed in; that the provider changing a person's address keeps their account and the head takes the new address; and that the sync account signs in through the password route while a person has no password to use there.

`--break session-secret` and `--break password-override` render without `OPENID_SESSION_SECRET` and without `ALLOW_EMAIL_LOGIN_OVERRIDE` and must make the run fail. What it cannot prove is a real provider's behaviour: its certificate chain, its claims (a provider that sends no `email`, an Entra token with `preferred_username` only), a client secret that has expired.

## What it does not do

- **One provider, one kind per installation.** No two providers side by side, no SAML or LDAP, no passkeys for the provider's accounts ([tenants.md](../self-host/tenants.md), "Passkeys, SAML and LDAP").
- **Roles stay in the tenant file.** The provider decides who may sign in (the domain); it does not decide a person's role, and a provider's groups are not read.
- **The method is not changed from Settings.** Settings shows it; going between a password installation and company sign-in links accounts and deletes passwords, so it stays the commands above. Nor are the provider, the issuer, the directory, the required group, the button's text or the email claim: they are the operator's edit of the tenant file.
- **A client that stops working later** (a secret that expired, deleted at the provider) still locks everyone out, and the way back is the operator's: the credential file under `<clients dir>/<tenant>/` (the sync account and that edit do not depend on the provider), then `veractl up`.
- **Under `joinPolicy: domain` the whole domain may join.** Every address on `allowedDomains` gets an account at its first sign-in as `access.member` (every agent and connector, no Settings, unless `access.member` says otherwise). Taking a person out of every role demotes them; it does not end their sessions or ban them ("Remove access" does). Under `roster` an address that is in no role cannot sign in.
- **A person outside `allowedDomains` has no link in People.** The invite link the head can still make for such an address (`POST /api/tenant/invites`) is not offered by People under company sign-in; list the address in a role and add its domain to `allowedDomains`.
- **An address change at the provider** is not followed: the head takes the new address at the next sign-in, and the tenant file still lists the old one.
- **The client secret's expiry** and whether the client id and secret belong to the provider are proved only by a sign-in.

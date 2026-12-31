# Accounts, spaces and devices in Rust

**Question.** Accounts are the weakest part of Rust for a server: TypeScript has ready libraries, here they are assembled. Is it cheap enough to keep the server in Rust?

**Answer.** Yes, keep Rust. The whole thin path took about 600 lines of Rust and 110 of SQL, well inside the two hours set before starting. The difficult parts (passkeys, OpenID Connect) are in mature libraries. What is left to write is ordinary code: the rules about who may do what, which are ours in any language.

Run on 31 December 2026 with axum 0.8, sqlx 0.9, webauthn-rs 0.6, openidconnect 4.1 and Postgres 18.

## What was walked through

A real Chrome with one authenticator for each of three invented people, a real Postgres, and a stand-in for Google or Microsoft.

- An invite opens an account with a passkey, and the passkey alone opens it again.
- An answer, an invite, a code and a signature work once. Four people who accept the same invite together: one gets in.
- An outside account opens or joins an account and never takes one over: an address nobody checked, an address that already has an account, a token made for another sign-in are all refused.
- Only who may invite does, the link goes to the mailbox and never to who invites, an invite is only for its address, and nobody can be invited into a personal space.
- Two teams and a personal space stay apart by the database's own rules. The query for notes does not say which space, on purpose, and each person still gets only their own, also with 150 mixed requests on few connections.
- A computer joins with a short code, proves itself with its own key and is cut off at once.
- A removed person sees nothing more. Another site cannot act for somebody.

Then the code was broken on purpose in 12 ways: 11 are caught. The one that is not leaves the account set on a database connection after its request. Nothing reads without setting its own first, so no path shows it, but it stays a rule to keep.

## What was learned

- **The database can be the second wall without tricks.** Three roles: one owns the tables and never logs in, one knows who people are and cannot read what they write, one reads only what the signed-in account may see.
- **webauthn-rs needs two small corrections:** it does not ask for a key that works without typing an address first, and it always asks for the quiet form under an input field.
- **Adding an outside account must never be a link.** Another site could open it after entering the provider as somebody else, who would then own the account. It was written wrong the first time and found by reading, not by a test.

|Measure||
|---|---|
|First build, on the devbox|69 s|
|Build after a change|10 s|
|Release build|114 s, one file of 12 MB|
|Memory after the walk|21 MB, debug build|

## What this does not prove

The time says little, because an agent wrote it. What matters more is what we now own and a TypeScript library would have given us tested by others: sessions and their end, invites, joining an outside account to an existing one, protection from other sites, limits on repeated attempts (still missing) and the way back in after losing every passkey (still missing). It is about 600 lines that a second person has to review before real people sign in. Three mistakes in it were found by reading and not by the walk: a link that added an outside account, an invite link shown to whoever invites, and invites into a personal space. All three now have a check. `openidconnect` is used at 4.1, since 5.0 is still an alpha.

## Left out

Sending mails, getting back in after losing every passkey, limits on repeated attempts, deleting an account, company sign-in (SAML) and members created by a company's directory (SCIM), and our own sign-in for other apps (an OAuth server). In TypeScript a library covers the last three. If they are needed before the product has customers who ask for them, a ready identity service beside the Rust server costs less than writing them.

Passkeys inside the desktop and phone apps were not tried: the plan is to sign in through the system's browser.

## Run it

`bun main.ts`. It needs Docker, Chrome and Rust, starts everything itself and leaves nothing running.

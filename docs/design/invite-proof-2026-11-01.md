# Invite and reset links proof: a real browser against a Docker-in-Docker install, 2026-11-01 (LOR-780)

A throwaway `docker:29-dind` (7 GB memory ceiling, port 13080 published on the box's loopback through a `socat` inside it), run under `dind.lock`, removed afterwards with its volume and the images built for it. The services image and the head's base image were built from the branch's commit `6faefed54` (`docker build --target services`, `deploy/fork/base-image.mjs`) and loaded with Mongo. `install.sh --version lor780 --features minimal --ingress none` made the installation (memory off, `doctor` passed); `tenant.yaml` was then edited to add a second voice (`helper`), a role `Support` that reaches only that voice, and `features.settings: true` with its key, and the installer ran again. The browser was Chromium driven by the omp `browser` tool. Nothing of the box's own installation was read or written.

## What ran, in the browser

1. The administrator signed in at `/login`. Their picker lists both voices (`Assistant`, `Helper`), role `ADMIN`.
2. People and roles, Add a person: `kim.lee@example.test`, role `Support`, "Add and make a link". The change is a `render` job. See "Found" below for what it took.
3. From the person's row, **Invite link**, "Make the link": the link `https://proof.example.test/invite#<43 characters>` was shown once, with its day.
4. With the administrator's cookies cleared, the link was opened on the loopback address. The page said "You are joining as Support. Choose a password for kim.lee@example.test." The name and a password (built at run time) were set and the person landed on `/c/new`, signed in. Their head role is `Support`, and `/api/config` lists one voice, `Helper`; the administrator's lists both.
5. The same link opened again: "This link does not work". Signing out and back in with the password set from the link worked.
6. The administrator made a **Reset password** link for the same person; it was used once (new password set, "Your password is changed"), the old password no longer signed in, the new one did, and the reset link refused a second use.

The head's log holds no occurrence of the invite token.

Screens from this run are `proof-*.png` in `~/.cache/renders/lor-780/`; the others there (every state of the invite and reset pages, the member rows, the link dialogs and the Add person steps, at 1440 and 390 px, light and dark) are rendered from the real components against a stubbed API.

## Found by the run

- **A change applied from Settings fails on a fresh compose install.** `assistant apply` (what the Settings service runs) defaults to `~/infra/librechat/compose.yml`, which only a devbox-shaped home has (`packages/cli/lib/doctor.mjs`, `DEFAULT_COMPOSE_PATH`); the installer's own `assistant up` passes the compose file. The job failed with "compose file ... no such file or directory". The proof made the symlink by hand (`/srv/assistant/admin/infra/librechat/compose.yml` to the product's `compose.yml`) and retried. This is not part of LOR-780 and is reported as a finding.
- **A retried change is a new job**, and the Add person link step kept watching the failed one, so the link never came. Fixed (`JobStatus` hands the retry to the dialog; a spec holds it). The proof's head image predates that fix, so the link was made from the person's row after the retry; the fixed path is covered by the spec only.

## Not shown

A non-administrator minting a link was not exercised in the browser (the session had ended); it, the expired link, the stored hash and the race are held by `tenantInvites.spec.js`. `google-sso` was not run (no Google): its pre-authorisation is the service's `isInvitedAddress` under that spec, and the page's Google variant is rendered with a stubbed API.

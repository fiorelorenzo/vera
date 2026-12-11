# The browser wizard's calls: a Docker-in-Docker proof, 2026-11-01 (LOR-774)

`deploy/install/isolation-proof.sh --no-memory --only doctor,profile-wizard`: the isolated install proof (`docs/install.md`, "Proof") on a throwaway `docker:dind`, under the box's one Docker-in-Docker lock, with
the services image, the browser image and the head built from this branch, `install.sh` from zero on the compose profile (`harness: container`, preset `full`, memory off), and the model a double. The new step,
`profile-wizard` in `packages/install/isolation-steps.mjs`, makes the calls the wizard makes, as the head's page makes them: the Settings API with the head's key and the administrator's signed identity, and
the head's own handoff and screen routes. The dind and everything in it was removed afterwards. What it does not cover: the page itself (the wizard's rendering is in `~/.cache/renders/lor-774/`, not committed, and its
behaviour is in the component spec) and a real site's sign-in.

```
[00:00] isolation proof 49669098: head assistant-librechat:src-1a4cb405c407, product iso-49669098, preset full, steps doctor,profile-wizard
[06:24] == 4. install.sh from zero (preset full, memory off)
[18:58] PASS doctor --compose
[19:00]   made the profile wizard (a name alone: no sign-in yet, accounts [])
[19:06]   the screen handoff on wizard opened on a web address, granted until 2026-11-01T18:18:16.110Z
[19:06]   a page that is not a web address (file:) is refused by the head's route: 400
[19:06]   the screen route carries the browser's display: RFB 003.008
[19:07]   "I am done": 200
[19:07]   imported cookies for two sites: 2 of 2 landed
[19:07]   detected: GitHub (detected), Notion (detected)
[19:08]   confirmed by hand and kept as notes: github.com, notion.so (team@example.test)
[19:08]   a host that is not a site is refused: 422
[19:09]   a profile made and cancelled is removed: {"name":"wizard-spare","removed":true}
[19:09]   no cookie value is in the record, the audit trail, the service's log or the import's answer, and the account a person typed is not in the audit trail
[19:09] PASS the browser wizard: a profile, a screen handoff on a web address, cookies for two sites detected, confirmed, a cancelled one removed
[19:12] PASS no reach outside
[19:37] cleanup: no container, network, volume, image or temporary directory of this run is left
```

The two sites were detected without a readable account (no tab was open on either), so the wizard's step three would report both as "Looks signed in", and the two confirmations are the notes the Browsers list draws apart
from a verified sign-in.

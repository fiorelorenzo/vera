# Expiry and deletion

Each artifact chooses when it expires, at publish, with `expiresInDays` on `publish_artifact` (the same field on `POST /artifacts`).

- Leave it off for a decision that should clear itself: the artifact expires after the installation's default (14 days).
- Set a number of days (1 to 365) to change when.
- Set `null` for something meant to stay, like a report or a reference: it never expires.

The owner sees the expiry date on the list from the first day, and can delete the artifact from the head.
A `replace` publish recomputes the expiry from the new publish. `get_artifact` and `list_artifacts` show `expiresAt` (null for never).

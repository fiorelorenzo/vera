# A credential on screen leaks through every inspection call

Read this before driving any console that renders a secret: an OAuth client, an API key, a webhook signing secret, a recovery code.

Measured twice in one run while creating an OAuth client in a cloud console:

- A screenshot of the "client created" dialog put part of the secret into the tool output.
- Reaching for the accessibility snapshot instead, the obvious "text only, so safer" move, put the whole secret there: the accessible name of a copy-to-clipboard button embeds the value it copies (`Copy to clipboard: <full secret>`). Any call that returns DOM text carries it the same way: a snapshot, an accessibility-tree dump, a script that returns `innerText`.

So the rule is not "avoid screenshots". From the moment a credential renders until it is dismissed, only two things may run:

1. a predicate that returns a boolean or a fixed heading string, and
2. a click.

Get the value out through a file the page downloads, or through one targeted script that reads the field's `.value`, stores it where the next step needs it and returns nothing.

A tool output is durable: it lands in a transcript, a provider log and possibly memory. A secret printed there has to be retired, not hoped away. Retiring a client secret that cannot be rotated in place means deleting the client and minting another (about a minute); confirm the deletion by reloading the list, not by the click appearing to work. Rotating a key somebody else holds is the owner's decision, so ask first (`skill://deciding-when-to-ask-owner`).

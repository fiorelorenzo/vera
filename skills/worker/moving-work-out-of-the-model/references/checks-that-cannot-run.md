# When a check cannot run, change the evidence, do not weaken the check

Detail behind `skill://moving-work-out-of-the-model`. The honest fix (moving mechanical work into code) opens
a hole if you take the easy shape.

Moving the mechanical work into code means the code needs a source to work against: a haystack to find the
span in. Some inputs do not have one, because an image has no text. The tempting move is to make the check
conditional, "skip the verbatim check when there is nothing to check it against". Do not: the input that
skips the check is exactly the input on which the model is most likely to invent, so the check disappears
precisely where it was load-bearing.

What works instead:

- **Name the two lanes in the data**, not with a nullable field. A null says "missing"; an enum says "this is
  a different kind of claim". Downstream code can then be unable to confuse them.
- **Change what a human is shown.** Where the verifiable span was the evidence, the raw source becomes the
  evidence: the page image, next to the fields. That is stronger than the substring check, not weaker: a
  plausible transcription of the wrong part of the document passes a substring check and does not survive a
  human looking at the page.
- **Never present an unverifiable string in the element that asserts verification.** A blockquote claims
  "these are the document's words". If nothing checked that, it is a lie in the UI.
- **Make the unchecked lane unreachable when the check could have run.** One guard: if the caller is holding
  the source, refuse the unchecked lane outright. Then the only way in is an input that genuinely has no
  source, and nobody can opt out for convenience.
- **Split the check and keep every part that still applies.** The validator here ran five checks and only
  one needed the source. Passing an explicit null skipped that one and kept four. An optional parameter would
  have hidden the decision; a required `T | null` puts it at the call site.

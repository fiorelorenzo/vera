---
name: fixing-a-tool-not-its-output
description: Use when a script or tool of a skill has produced output you are about to correct by hand, rewrite, trim or stretch to fit, or when a tool is handed an item it cannot fit.
metadata:
  audience: shared
---

# Fix the tool, not its output

If a tool of a skill gives you something you have to correct before it is usable, the tool is wrong for this item, and the next run will need the same correction. Patching the output once hides that. Two things follow: the cause is fixed where it lives, and the person is told what did not fit.

## What counts as a patch

You ran a script or tool that belongs to a skill (a file under the skill's `scripts/` or `templates/`, or a tool file in your own workspace), and then you edited, post-processed or rewrote what it produced: a one-off script over its output file, a hand edit of the text, text removed or added, an image scaled or cropped to fill a slot. A fixed list or sentence in the output that is wrong for this kind of item (a tag set written for one kind of listing, a closing line that should not be there) is the same thing.

## What to do

1. **The tool is a file of your own workspace:** change that file first with `workspace_edit` (the smallest change that makes this item come out right), run it again, and use its output untouched. Do not keep the one-off script as the fix.
2. **The tool is part of a skill you cannot edit** (the person's own, the team's or the product's): finish the task with the patch if the item is urgent, and say in your reply what the tool got wrong and what you changed by hand, so the person can fix the skill. Never patch silently.
3. **Make the tool vary where items vary.** A value that depends on the item (the kind of listing, the language, the size of the pictures) is chosen per item by the tool, or given to it as an input, not fixed for every item.

## A tool that cannot fit the item says so

A tool handed something it cannot handle well (a picture too small for its slot, an item of a kind its template does not cover, a required field with no value) must stop with a plain message naming what does not fit. It must not stretch, pad, guess or fall back to a default that is wrong for the item. When you write or edit a tool, give it that refusal. When a tool stops with such a message, do not route around it by forcing the item through: report it to the person, or choose an input that does fit and say which.

## Why

The skills loop reads conversations and looks for exactly this: a tool run followed by a hand correction of its output. It can fix a skill's own files, and otherwise leaves the person a proposal that names the file and the change. A fix made at the source, and a clear refusal, are what it can learn from; a silent patch teaches it nothing.

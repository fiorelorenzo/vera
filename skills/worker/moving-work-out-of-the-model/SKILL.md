---
name: moving-work-out-of-the-model
description: Use when a model-backed feature fails intermittently on a mechanical step (copying a span, emitting exact JSON, echoing an id, formatting a date) and you are about to sharpen the prompt or add a retry, before claiming a prompt change fixed anything, or before writing that a model cannot do it.
metadata:
  audience: worker
---

# Moving mechanical work out of the model

**When a model reliably fails at a mechanical subtask, move the subtask out of the model instead of
instructing harder. Measure the rate first, because the two fixes everyone reaches for can measure exactly
zero.**

A mechanical subtask has a single correct answer that the surrounding code could compute or verify:
copying a span verbatim, echoing an id, emitting a fixed shape, formatting a date. It is not a judgement,
where which answer is right is the content of the model's contribution. Claims other than this one are
`skill://independent-reverification`.

## The measurement behind this

One real PDF, one prompt, counting how often the model's quoted excerpt was a substring of the text it had
been given:

| Attempt | Pass rate |
| --- | --- |
| weakest model available | 0/6 |
| **prompt sharpened to describe the exact mistake, in the model's own failure wording** | **0/8** |
| one retry, feeding the rejection reason back | 4/8 |
| strongest model | 7/7 |
| **the app locating the span itself, weakest model** | **10/10** |

Read the second row twice: a rule naming the precise error, written after reading the model's own words
about it, changed nothing. The retry roughly halved the failure and did not remove it.

A second, independent instance: a prompt asking a model for QA test cases from a ticket carried the rule
"with only the request and no commits, if the description is empty, one test case on the title is better
than eight invented ones". Given two tickets with an empty description and no linked commits, it wrote eight
cases for one and seven for the other, all describing screens no commit implemented, and a QA session spent
an afternoon looking for them. The rule named the failure, the input condition and the number, and measured
zero. What fixed it was refusing to call the model when the input carries nothing to derive from, and
checking the paths each case claims to cover against the paths the linked commits touched: both decidable
in code, neither requestable.

**A prompt rule cannot enforce a precondition on its own input.** If the code can tell that the input is
empty, insufficient or unverifiable, the code acts on it. Telling the model what to do with bad input leaves
it free to produce a plausible answer, and plausible is exactly what you cannot detect downstream.

## What to do, in order

1. **Measure before touching anything.** Run the same input 6 to 10 times and count. A single failure is not
   a rate and a single green run is not a fix; below about 6 samples you cannot tell 80% from 100%.
2. **Check the model first**, the biggest single lever (0/3 to 3/3 across tiers on the same prompt, more
   than any prompt edit measured). If the feature is rare and high-value, pin the strong model. Verify the
   knob lands: an invalid value in the setting should produce an error; if it does not, it is ignored.
3. **Ask what the model is actually good at here.** Separate judgement from mechanics. In the case above the
   model got every extracted field right in all ten runs and only failed to transcribe; that asymmetry is the
   signal that the mechanics belong in code.
4. **Move the mechanical part into code and keep the judgement in the model.** Derive the span, id or shape
   from the model's output plus the source. It becomes correct by construction and no model can regress it.
5. **Keep the validation that caught it.** It now passes trivially, which is the point, and it will catch the
   locator being wrong later. Never loosen a check to accommodate a model.
6. **Keep a fallback to the old path** for inputs the code cannot handle, so nothing that works today
   regresses and the change can land without a flag.

## Measure in buckets, because an aggregate hides the regression you just caused

Bucket the eval by the property the change acts on and read every bucket. A change that fixes the common case
by breaking the rare one improves the aggregate. Measured on 27 real cases pairing a social post with what a
human wrote under it: the complaint was that suggestions read as machine-written, the cause was length (median
123 words against the human's 7), and two changes later the overall median was 12 against 7. Bucketed by the
human's own reply length, the three long cases (39, 39 and 130 words) had collapsed to 12, 11 and 9: always
too long had become always too short, and the headline improved on the way. Two runs of the same tree also
disagreed on the pass count (11 and 14 of 27) while agreeing on every bucket median.

A subagent reporting an aggregate has not verified the change; put the bucketed table in the acceptance
criteria or re-measure yourself. And a description and an instruction must not be the same sentence: the
collapse traced to one clause in a generated description ("a typical one runs about 7 words, and a draft
that misses that length is wrong"), whose second half was an instruction that won over the task wording.
Keep every imperative in the section that instructs. Full table: `references/bucketed-measurement.md`.

## Three traps

**Do not write the diagnosis before reproducing it.** A confident cause was filed from one production log
line, and both of its claims were false once the document was extracted and looked at. Extract the input,
run it, read it.

**A required field the model cannot know is pressure to invent.** Given a document with no readable text, the
same model produced a complete, plausible, entirely fictional contract naming a company that does not exist,
stopped only by luck. Never send an empty or near-empty input to a model, and make a field nullable wherever
silence is a legitimate reading, refusing later at the point a human can act.

**Never write down that a model cannot do something you have not tried.** After moving transcription into
code I refused image-only documents and wrote in the issue that no OCR was available. The human asked why we
were not using the vision model we already paid for: the adapter in the pipeline answered
`promptCapabilities: {"image": true}` in the handshake the code performed on every run, the SDK's prompt
parameter had always taken content blocks, and the same weak model read all four pages of the scan. A
sentence about your implementation becomes a sentence about the model's limits once it lands in a repo.
Test the capability, or write "I have not tried".

## When a check cannot run, change the evidence, do not weaken the check

Moving the work into code needs a source to work against. Some inputs have none (an image has no text). Do not
make the check conditional ("skip the verbatim check when there is nothing to check against"): the input that
skips it is the one on which the model is most likely to invent. Name the two lanes in an enum, not a null;
show the human the raw source as evidence; never present an unverifiable string in an element that asserts
verification; make the unchecked lane unreachable when the caller holds the source; split the check and keep
every part that still applies. Detail: `references/checks-that-cannot-run.md`.

## One operational trap

A shelled-out binary fails the way a bad input does. Collapse both into one per-item "skip with a reason"
and a missing binary becomes: every item skipped, every cursor advanced, the run reports success. Give
`ENOENT` its own path that fails loudly, skip only genuinely bad input, and install the binary everywhere the
tests run, not only in the container image: the runner executing the suite directly is the one that will be
missing it, and your own machine will pass.

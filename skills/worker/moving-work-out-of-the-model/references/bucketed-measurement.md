# Measuring in buckets

Detail behind `skill://moving-work-out-of-the-model`. Bucket the eval by the property the change acts on, and
read every bucket.

Measured on 27 real cases pairing a social-media post with what the human actually wrote under it. The
complaint was that suggestions read as machine-written; the measurable cause was length, a median of 123
words against the human's 7. Two changes later the overall median was 12 against 7, which reads like
success. Bucketed by how long the human's own reply really was, it was not:

| bucket | n | human | suggestion |
| --- | --- | --- | --- |
| very short | 16 | 3 | 12 |
| short | 8 | 18 | 17 |
| long | 3 | 39 | 11 |
| all | 27 | 7 | 12 |

The three cases where the human wrote 39, 39 and 130 words came back as 12, 11 and 9. The feature had gone
from always-too-long to always-too-short, and the headline number improved on the way (collapsing the long
cases from 39/39/130 to 12/11/9). Two independent runs of the same tree also disagreed on the pass count (11
of 27 and 14 of 27) while agreeing on every bucket median, so the aggregate was both misleading and the
noisier of the two.

## What follows

**A subagent reporting an aggregate has not verified the change.** The agent that made this change reported
the improved median honestly and attributed the long-case collapse to sampling variance. It was not variance,
it was three of three. Ask for the bucketed table in the acceptance criteria, or re-measure yourself.

**A description and an instruction must not be the same sentence.** The collapse traced to one clause in a
generated description of the human's habits: "a typical one runs about 7 words, and a draft that misses that
length is wrong however well it is written". The second half is an instruction, it sat where the task-level
wording could not override it, and it won. Deleting it recovered the long bucket without moving the short
ones. Where a prompt has a section that describes and a section that instructs, keep every imperative in the
instructing one.

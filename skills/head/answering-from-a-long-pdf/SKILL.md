---
name: answering-from-a-long-pdf
description: Use when the owner asks a question that a long PDF (dozens to hundreds of pages, or several of them) should answer, and reading the whole file into the conversation would be too much.
metadata:
  audience: head
---

# Answer from a long PDF by reading only the pages that matter

Do not read the whole file and do not send it to the provider. Find the few pages that answer the question in the sandbox, read those, and quote their page numbers. Load the tools with `tool_search` if they are not in hand (`skill://working-in-the-sandbox` for how files and runs work).

1. **Save it.** An attachment of this conversation is not in your folder yet: `workspace_save_attachment { file_id, path: "docs/<name>.pdf" }`. A file already in your folder needs nothing.
2. **Extract per page and rank, in one `workspace_run`.** Set `timeoutSeconds` for the size (a few minutes for 300 pages). Put the question's own words in `TERMS` (lowercase, no filler words; add the forms a document would use, such as singular and plural, and both languages if the document may be in another one):

```python
import re, subprocess, math, collections
PDF = "docs/name.pdf"
TERMS = ["term one", "term two"]
txt = subprocess.run(["pdftotext", "-layout", PDF, "-"], capture_output=True, text=True).stdout
pages = txt.split("\f")
if pages and not pages[-1].strip(): pages.pop()
low = [p.lower() for p in pages]
words = sorted({w for t in TERMS for w in re.findall(r"\w+", t)})
df = {w: sum(1 for p in low if w in p) for w in words}
def score(p):
    toks = collections.Counter(re.findall(r"\w+", p))
    s = sum(math.log(1 + toks[w]) * math.log(1 + len(low) / df[w]) for w in words if df[w])
    return s + 2 * sum(1 for t in TERMS if t in p)  # a whole phrase on one page counts extra
top = sorted(range(len(low)), key=lambda i: -score(low[i]))[:5]
print(len(pages), "pages;", sum(1 for p in pages if p.strip()), "with text")
for i in sorted(top):
    print(f"--- page {i + 1} (score {score(low[i]):.1f}) ---")
    print(pages[i].strip()[:3000])
```

3. **Read what it printed.** The run's output holds the best five pages. If they do not answer, change `TERMS` (a synonym, a number format, a section name) and run again; read a neighbouring page with `pdftotext -layout -f N -l N` when a table or a sentence runs over a page break. Do not widen to the whole document.
4. **Answer from those pages only,** and quote page numbers (`p. 212`) for every figure and every rule. If no page supports an answer, say that the document does not seem to contain it and which words you searched for; never fill the gap from memory.

## A page with no text is a scan

The run's first line counts the pages with text. When most pages are empty, the PDF is images, and ranking finds nothing. Do not guess. Render the page you need with `pdftoppm -r 110 -f N -l N -png docs/name.pdf out/page` and look at it with `workspace_view_image`; when more than a few pages of a scan matter, make a copy with text first (`skill://reading-a-scan-with-ocr`) and rank its pages as above. A few empty pages among text ones are usually figures, so look at one only if the question points there.

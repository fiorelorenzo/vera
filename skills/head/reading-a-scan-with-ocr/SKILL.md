---
name: reading-a-scan-with-ocr
description: Use when a scanned PDF or a photo of a document has to become text (a searchable copy, the whole text of a scan, a scan of more pages than you can look at), or when you cannot see pictures and the document has no text layer.
metadata:
  audience: head
---

# Turn a scan into text in the sandbox

A page or two that you can see: look at them (the attachment itself, or `workspace_view_image` on a rendered page) and answer. OCR is for the rest: a long scan, a copy whose text can be selected and searched, or a model that cannot read pictures.

1. **Have the file in your folder.** An attachment of this conversation: `workspace_save_attachment { file_id, path: "docs/<name>.pdf" }`. Load the tools with `tool_search` if they are not in hand.
2. **Run it, in one `workspace_run`** (python). Set `timeoutSeconds` for the size: about 5 seconds a page, more on a busy machine, and read a longer scan in ranges of 30 pages, one run each, with `FIRST` and `LAST`: each run adds its pages to the same copy. `LANGS` names the document's own languages, never the language of the conversation: Italian and English are installed, `ita+eng` reads both.

```python
import os, subprocess, sys
SRC, LANGS, FIRST, LAST = "docs/name.pdf", "ita+eng", 1, 30
OUT = SRC.rsplit(".", 1)[0] + "-text.pdf"
image = not SRC.lower().endswith(".pdf")
source = OUT if FIRST > 1 and os.path.exists(OUT) else SRC
run = subprocess.run(
    ["ocrmypdf", "-l", LANGS, "--jobs", "2", "--output-type", "pdf", "--rotate-pages", "--deskew", "--skip-text", "--invalidate-digital-signatures", "--sidecar", "/tmp/read.txt"]
    + (["--image-dpi", "200"] if image else ["--pages", f"{FIRST}-{LAST}"]) + [source, OUT],
    capture_output=True, text=True)
if run.returncode != 0:
    sys.exit(run.stderr[-1500:])
pages = subprocess.run(["pdftotext", "-layout", OUT, "-"], capture_output=True, text=True).stdout.split("\f")[:-1]
for i, read in enumerate(open("/tmp/read.txt", encoding="utf-8").read().split("\f")[:len(pages)]):
    if not read.startswith("[OCR skipped"): pages[i] = read  # the engine's own line order; the copy can break a tilted line in two
for number in range(FIRST, min(LAST, len(pages)) + 1):
    print(f"--- page {number} ---\n{pages[number - 1].strip()[:3000]}")
print(f"tesseract, {LANGS}: pages {FIRST}-{min(LAST, len(pages))} of {len(pages)}, {sum(1 for p in pages if p.strip())} with text so far, copy in {OUT}")
```

3. **Read the output page by page.** It is cut when long: read the rest with `pdftotext -layout -f N -l N` on the copy, where a word of a tilted line can land above or below it: put it back in its line before you quote an amount. A question on a long scan goes on as in `skill://answering-from-a-long-pdf`, on the copy.
4. **Say what it is.** Tell the person the text comes from OCR, with the engine and the languages, and quote page numbers. OCR mistakes digits and names: check every amount, date, IBAN or name you rely on against the picture of its page (`pdftoppm -r 150 -f N -l N -png <copy> out/page`, then `workspace_view_image`) when you can see pictures, and say it is unchecked when you cannot.

## When it goes wrong

- **Few words, or nonsense**: wrong language, or a page photographed at an angle or too small. Try the document's language alone, then look at the page. Do not fill in what the engine did not read.
- **Handwriting**: tesseract does not read it. Say so; look at the page if you can.
- **Another language**: only Italian and English data are in the image. Name the language you need and stop.
- **A signed or certified PDF**: the copy is a new file and carries no signature. Hand over the original with it.

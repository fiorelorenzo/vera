const ACRONYMS = new Set(['gpt', 'llm', 'ai', 'glm']);

/**
 * TENANT-ONLY (LOR-729): a readable name for a model id no catalog labels, so a chip never shows a raw id:
 * `claude-opus-5-5` -> "Claude Opus 5.5", `gpt-5-mini` -> "GPT 5 mini". A trailing date (`-20251001`) is dropped, a vendor
 * prefix (`anthropic/`) too, and two short numbers in a row read as a version (`5-5` -> `5.5`).
 */
export function humanizeModelId(id: string): string {
  const base = id.slice(id.lastIndexOf('/') + 1).replace(/[-_]\d{8}$/, '');
  const words = base.split(/[-_\s]+/).filter(Boolean);
  const out: string[] = [];
  for (const word of words) {
    const previous = out[out.length - 1];
    if (/^\d{1,2}$/.test(word) && previous != null && /^\d{1,2}(\.\d{1,2})*$/.test(previous)) {
      out[out.length - 1] = `${previous}.${word}`;
    } else {
      out.push(word);
    }
  }
  const label = out
    .map((word, index) => {
      if (ACRONYMS.has(word.toLowerCase())) {
        return word.toUpperCase();
      }
      /** Only the first word and the family names read capitalised; a size or a tier (`mini`) stays as the vendor writes it. */
      const capital =
        index === 0 || /^(opus|sonnet|haiku|pro|flash|ultra|turbo|codex)$/i.test(word);
      return capital ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    })
    .join(' ');
  return label === '' ? id : label;
}

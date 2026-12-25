/**
 * TENANT-ONLY. Vera's opening line about a matter: body-large text, balanced, at most three lines. A longer one ends at a word with
 * an ellipsis, and a press shows the whole of it.
 */
import { useLayoutEffect, useRef, useState } from 'react';

const LINES = 3;
/** `text-lg`'s leading, where the browser does not say. */
const LINE_HEIGHT_PX = 28;

/** The words of `text` that fit the lines of `line` with an ellipsis after them, or null where all of it does. */
function cutAtWord(line: HTMLElement, text: string): string | null {
  const probe = line.cloneNode(false) as HTMLElement;
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.width = `${line.clientWidth}px`;
  line.parentElement?.appendChild(probe);
  const room = (parseFloat(getComputedStyle(line).lineHeight) || LINE_HEIGHT_PX) * LINES + 1;
  const fits = (value: string) => {
    probe.textContent = value;
    return probe.offsetHeight <= room;
  };
  let cut: string | null = null;
  if (!fits(text)) {
    const words = text.split(/\s+/);
    const upTo = (count: number) =>
      `${words
        .slice(0, count)
        .join(' ')
        .replace(/[.,;:!?([{–-]+$/, '')}…`;
    let low = 1;
    let high = words.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(upTo(middle))) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    cut = upTo(low);
  }
  probe.remove();
  return cut;
}

export default function OpeningLine({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [cut, setCut] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);

  useLayoutEffect(() => {
    const line = ref.current;
    if (line == null) {
      return undefined;
    }
    let width = -1;
    const fit = () => {
      width = line.clientWidth;
      setCut(cutAtWord(line, text));
    };
    fit();
    /* The words are measured in the font they are read in. */
    void document.fonts?.ready.then(fit);
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    /* Its height follows the cut: only another width asks for a new one. */
    const observer = new ResizeObserver(() => {
      if (line.clientWidth !== width) {
        fit();
      }
    });
    observer.observe(line);
    return () => observer.disconnect();
  }, [text]);

  return (
    <p
      ref={ref}
      className="animate-fadeIn text-text-primary w-full max-w-2xl text-center text-lg font-medium text-balance [overflow-wrap:anywhere]"
    >
      {cut == null ? (
        text
      ) : (
        <button
          type="button"
          aria-expanded={whole}
          onClick={() => setWhole((open) => !open)}
          className="focus-visible:ring-ring-primary w-full rounded-md text-balance focus-visible:ring-2 focus-visible:outline-none"
        >
          {whole ? text : cut}
        </button>
      )}
    </p>
  );
}

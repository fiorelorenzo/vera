/**
 * Product module (docs/develop/head/tool-files.md, "A scan or a photo a person attaches"): what a PDF with no text layer (a
 * scan) becomes for a model that cannot read it as a document. One place holds it for both ways a scan
 * arrives: a file a tool fetched (`api/server/services/mcpFileLinks.js`) and one a person attached
 * (`encodeAndFormatDocuments`, the Bedrock branch, and the upload route in `api/server/services/Files/scanUploads.js`).
 */
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RenderedPdf, RenderPdfPagesOptions } from './pdfPages';
import type { ImageUrlBlock, ImageUrlDocumentBlock } from '~/types';
import { renderPdfPages } from './pdfPages';

/** How many pages of a scan a person's attachment shows the model when the provider cannot take the PDF itself. */
export const ATTACHED_SCAN_MAX_PAGES = 10;
/** Most base64 characters over all the pages of one attached scan together (about 1.8 MB of JPEG). */
export const ATTACHED_SCAN_MAX_BASE64_CHARS = 2_400_000;
/**
 * What every scan attached to one message may show together. Twenty pictures is where Anthropic's own limit on
 * a request's images turns (past 20, no side may pass 2000 px, which is the most a page is drawn at here), and
 * the characters are two scans' worth, well inside a request's 32 MB.
 */
export const ATTACHED_SCANS_MAX_PAGES = 20;
export const ATTACHED_SCANS_MAX_BASE64_CHARS = 4_800_000;
/** Pictures held for the next turn: every turn resends the earlier attachments, and drawing a page is not free. */
const CACHE_MAX_CHARS = 24_000_000;
/** Files remembered, scans and PDFs with text together: a PDF with text costs a hash, not pictures, and is remembered to be left alone. */
const CACHE_MAX_FILES = 512;

/** What is left to show of a message's scans: each scan takes its pages from it, in the order they are encoded. */
export interface ScanBudget {
  pages: number;
  chars: number;
}

export const newScanBudget = (): ScanBudget => ({
  pages: ATTACHED_SCANS_MAX_PAGES,
  chars: ATTACHED_SCANS_MAX_BASE64_CHARS,
});

export interface ScanPictures {
  /** One picture part per drawn page, in order. */
  parts: ImageUrlBlock[];
  /** Pages drawn and pages the PDF has. */
  shown: number;
  total: number;
  /** What to tell the model about the pictures that follow, ready to be appended to a note. */
  sentence: string;
}

/**
 * Whether any page of a PDF has a text layer: the line between a document whose text can be read and a scan,
 * which is a picture of one. Stops at the first page that has text, so a text PDF costs one page.
 * Rejects when the PDF cannot be opened.
 */
export async function hasTextLayer(buffer: Buffer): Promise<boolean> {
  // Imported inline so that Jest can test other routes without failing due to loading ESM
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      try {
        const { items } = await page.getTextContent();
        if (items.some((item) => 'str' in item && item.str.trim() !== '')) {
          return true;
        }
      } finally {
        page.cleanup();
      }
    }
    return false;
  } finally {
    await pdf.destroy();
  }
}

/** The first pages of a PDF as picture parts and the sentence that says which pages they are; null when none could be drawn. */
export async function pagePictures(
  buffer: Buffer,
  options: RenderPdfPagesOptions,
  render: (buffer: Buffer, options: RenderPdfPagesOptions) => Promise<RenderedPdf> = renderPdfPages,
): Promise<ScanPictures | null> {
  const { pages, totalPages } = await render(buffer, options);
  if (pages.length === 0) {
    return null;
  }
  return {
    parts: pages.map(({ mimeType, data }) => ({
      type: 'image_url',
      image_url: { url: `data:${mimeType};base64,${data}` },
    })),
    shown: pages.length,
    total: totalPages,
    sentence: followSentence(pages.length, totalPages, 'result'),
  };
}

/** The sentence that says which pages follow `where` (a tool's result, a note) and that they are pictures. */
export function followSentence(shown: number, total: number, where: string): string {
  const which =
    shown === total
      ? `its ${shown === 1 ? 'page' : 'pages'}`
      : `its first ${shown} of ${total} pages`;
  return ` ${which[0].toUpperCase()}${which.slice(1)} follow${shown === 1 ? 's' : ''} this ${where} as ${shown === 1 ? 'a picture' : 'pictures'}: read ${shown === 1 ? 'it' : 'them'} there.`;
}

/** What was worked out for a file, by the hash of its bytes: its pages drawn, or null when it is sent as it is (it has text, or it cannot be drawn). */
interface HeldScan {
  parts: ImageUrlBlock[];
  total: number;
}
const held = new Map<string, HeldScan | null>();
let heldChars = 0;

const sizeOf = (scan: HeldScan | null): number =>
  (scan?.parts ?? []).reduce((sum, part) => sum + part.image_url.url.length, 0);

function remember(key: string, scan: HeldScan | null): void {
  held.set(key, scan);
  heldChars += sizeOf(scan);
  for (const [oldest, value] of held) {
    if ((heldChars <= CACHE_MAX_CHARS && held.size <= CACHE_MAX_FILES) || oldest === key) {
      break;
    }
    held.delete(oldest);
    heldChars -= sizeOf(value);
  }
}

/**
 * What a scan a person attached is shown to a provider that reads a PDF's text layer only (Bedrock's Converse
 * document): a line saying what the pictures are, then the pages, as many as `budget` (what the message's other
 * scans left) allows. Null when the PDF has a text layer, which that provider reads as it is, when the pages cannot
 * be drawn or none fits what is left (the PDF then goes as it was, and the failure is logged once). What was drawn is
 * held by the hash of the bytes, so the next turns, which resend the file, and a PDF that cannot be drawn, which would
 * otherwise be tried again every turn, cost nothing; the note is made for each caller, with its own name for the file.
 */
export async function attachedScanPictures(
  buffer: Buffer,
  name: string | undefined,
  budget: ScanBudget = newScanBudget(),
): Promise<ImageUrlDocumentBlock[] | null> {
  const key = createHash('sha256').update(buffer).digest('hex');
  if (!held.has(key)) {
    try {
      const textual = await hasTextLayer(buffer);
      const pictures = textual
        ? null
        : await pagePictures(buffer, {
            maxPages: ATTACHED_SCAN_MAX_PAGES,
            maxBase64Chars: ATTACHED_SCAN_MAX_BASE64_CHARS,
          });
      remember(key, pictures && { parts: pictures.parts, total: pictures.total });
    } catch (error) {
      logger.warn(
        `[attachedScanPictures] Could not tell or draw the pages of ${name ?? 'a PDF'}: ${error instanceof Error ? error.message : String(error)}`,
      );
      remember(key, null);
    }
  }
  const scan = held.get(key) ?? null;
  if (scan == null) {
    return null;
  }
  let shown = 0;
  let chars = 0;
  for (const part of scan.parts) {
    const size = part.image_url.url.length;
    if (shown >= budget.pages || chars + size > budget.chars) {
      break;
    }
    shown++;
    chars += size;
  }
  if (shown === 0) {
    return null;
  }
  budget.pages -= shown;
  budget.chars -= chars;
  const label = (name ?? 'document').replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120);
  return [
    {
      type: 'text',
      text: `The attached PDF "${label}" has no text layer (it is a scan).${followSentence(shown, scan.total, 'note')}`,
    },
    ...scan.parts.slice(0, shown),
  ];
}

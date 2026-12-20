/**
 * Product module (docs/head/tool-files.md, "A scan or a photo a person attaches"): what a PDF with no text layer (a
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
/** Most base64 characters over all the pages of an attached scan together (about 1.8 MB of JPEG). */
export const ATTACHED_SCAN_MAX_BASE64_CHARS = 2_400_000;
/** Pictures held for the next turn: every turn resends the earlier attachments, and drawing a page is not free. */
const CACHE_MAX_CHARS = 24_000_000;
/** Files remembered, scans and PDFs with text together: a PDF with text costs a hash, not pictures, and is remembered to be left alone. */
const CACHE_MAX_FILES = 512;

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
  const which =
    pages.length === totalPages
      ? `its ${pages.length === 1 ? 'page' : 'pages'}`
      : `its first ${pages.length} of ${totalPages} pages`;
  return {
    parts: pages.map(({ mimeType, data }) => ({
      type: 'image_url',
      image_url: { url: `data:${mimeType};base64,${data}` },
    })),
    shown: pages.length,
    total: totalPages,
    sentence: ` ${which[0].toUpperCase()}${which.slice(1)} follow${pages.length === 1 ? 's' : ''} this result as ${pages.length === 1 ? 'a picture' : 'pictures'}: read ${pages.length === 1 ? 'it' : 'them'} there.`,
  };
}

/** What was worked out for a file, by the hash of its bytes: the parts to send, or null when it is sent as it is. */
const held = new Map<string, ImageUrlDocumentBlock[] | null>();
let heldChars = 0;

const sizeOf = (parts: ImageUrlDocumentBlock[] | null): number =>
  (parts ?? []).reduce(
    (sum, part) => sum + (part.type === 'image_url' ? part.image_url.url.length : 0),
    0,
  );

function remember(key: string, parts: ImageUrlDocumentBlock[] | null): void {
  held.set(key, parts);
  heldChars += sizeOf(parts);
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
 * document): a line saying what the pictures are, then the pages. Null when the PDF has a text layer, which that
 * provider reads as it is, and when the pages cannot be drawn (the PDF then goes as it was, and the failure is logged).
 * Held for the next turns, which resend the file.
 */
export async function attachedScanPictures(
  buffer: Buffer,
  name: string | undefined,
): Promise<ImageUrlDocumentBlock[] | null> {
  const key = createHash('sha256').update(buffer).digest('hex');
  if (held.has(key)) {
    return held.get(key) ?? null;
  }
  try {
    if (await hasTextLayer(buffer)) {
      remember(key, null);
      return null;
    }
    const pictures = await pagePictures(buffer, {
      maxPages: ATTACHED_SCAN_MAX_PAGES,
      maxBase64Chars: ATTACHED_SCAN_MAX_BASE64_CHARS,
    });
    if (pictures == null) {
      return null;
    }
    const label = (name ?? 'document').replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120);
    const parts: ImageUrlDocumentBlock[] = [
      {
        type: 'text',
        text: `The attached PDF "${label}" has no text layer (it is a scan).${pictures.sentence.replace('this result', 'this note')}`,
      },
      ...pictures.parts,
    ];
    remember(key, parts);
    return parts;
  } catch (error) {
    logger.warn(
      `[attachedScanPictures] Could not tell or draw the pages of ${name ?? 'a PDF'}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

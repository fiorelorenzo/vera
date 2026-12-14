import type { RenderParameters } from 'pdfjs-dist/types/src/display/api';

/** One page of a PDF drawn as a JPEG, base64 encoded. */
export interface RenderedPdfPage {
  /** 1-based page number in the PDF. */
  page: number;
  mimeType: 'image/jpeg';
  data: string;
}

export interface RenderedPdf {
  pages: RenderedPdfPage[];
  /** Pages the PDF has, of which `pages` is the first few that fit the budget. */
  totalPages: number;
}

export interface RenderPdfPagesOptions {
  /** Most pages drawn. Default 5. */
  maxPages?: number;
  /** Most base64 characters over all pages together. Default 280,000. */
  maxBase64Chars?: number;
}

/** What pdf.js builds in Node: its canvas factory draws on `@napi-rs/canvas`, which encodes JPEG itself. */
interface NodeCanvasFactory {
  create(
    width: number,
    height: number,
  ): { canvas: { toBuffer(mime: 'image/jpeg', quality?: number): Buffer }; context: unknown };
  destroy(canvasAndContext: unknown): void;
}

const DEFAULT_MAX_PAGES = 5;
const DEFAULT_MAX_BASE64_CHARS = 280_000;
/** Page widths tried in turn, in pixels, until the first page fits the budget. */
const WIDTHS = [1400, 1000, 700, 500];
const JPEG_QUALITY = 75;

/**
 * Draws the first pages of a PDF as pictures, for a model that cannot take the PDF itself and a file
 * with no text layer (a scan). The width is the widest of a short ladder at which the first page
 * still fits `maxBase64Chars`, and pages are added while the total stays within it, so what is
 * returned is always something a tool result can carry. Rejects when the PDF cannot be opened or
 * drawn (including a host with no canvas).
 */
export async function renderPdfPages(
  buffer: Buffer,
  {
    maxPages = DEFAULT_MAX_PAGES,
    maxBase64Chars = DEFAULT_MAX_BASE64_CHARS,
  }: RenderPdfPagesOptions = {},
): Promise<RenderedPdf> {
  // Imported inline so that Jest can test other routes without failing due to loading ESM
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    const totalPages = pdf.numPages;
    const pages: RenderedPdfPage[] = [];
    const canvasFactory = pdf.canvasFactory as NodeCanvasFactory;
    let used = 0;
    let width = WIDTHS[0];
    for (let number = 1; number <= Math.min(totalPages, maxPages); number++) {
      const page = await pdf.getPage(number);
      try {
        const natural = page.getViewport({ scale: 1 }).width || 1;
        let data: string | null = null;
        for (const candidate of number === 1 ? WIDTHS : [width]) {
          const viewport = page.getViewport({ scale: candidate / natural });
          const { canvas, context } = canvasFactory.create(
            Math.ceil(viewport.width),
            Math.ceil(viewport.height),
          );
          await page.render({
            canvasContext: context,
            viewport,
            canvas,
          } as unknown as RenderParameters).promise;
          const encoded = canvas.toBuffer('image/jpeg', JPEG_QUALITY).toString('base64');
          canvasFactory.destroy({ canvas, context });
          if (used + encoded.length <= maxBase64Chars) {
            data = encoded;
            width = candidate;
            break;
          }
        }
        if (data == null) {
          break;
        }
        used += data.length;
        pages.push({ page: number, mimeType: 'image/jpeg', data });
      } finally {
        page.cleanup();
      }
    }
    return { pages, totalPages };
  } finally {
    await pdf.destroy();
  }
}

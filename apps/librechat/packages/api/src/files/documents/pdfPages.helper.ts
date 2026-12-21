import { renderPdfPages } from './pdfPages';
import { createScannedPdf, jpegSize } from './pdfFixtures.helper';

export interface PdfPagesResult {
  name: string;
  pages?: {
    page: number;
    mimeType: string;
    jpeg: boolean;
    chars: number;
    width?: number;
    height?: number;
  }[];
  totalPages?: number;
  error?: string;
}

async function run(
  name: string,
  buffer: Buffer,
  options?: Parameters<typeof renderPdfPages>[1],
): Promise<PdfPagesResult> {
  try {
    const { pages, totalPages } = await renderPdfPages(buffer, options);
    return {
      name,
      totalPages,
      pages: pages.map(({ page, mimeType, data }) => ({
        page,
        mimeType,
        jpeg: Buffer.from(data, 'base64')
          .subarray(0, 3)
          .equals(Buffer.from([0xff, 0xd8, 0xff])),
        chars: data.length,
        ...jpegSize(Buffer.from(data, 'base64')),
      })),
    };
  } catch (error) {
    return { name, error: error instanceof Error ? error.message : String(error) };
  }
}

async function main(): Promise<void> {
  const scan = createScannedPdf(3);
  const results = [
    await run('all', scan),
    await run('capped', scan, { maxPages: 2 }),
    await run('nothing fits', scan, { maxBase64Chars: 10 }),
    await run('tall', createScannedPdf(1, [100, 20000])),
    await run('wide', createScannedPdf(1, [20000, 100])),
    await run('normal', createScannedPdf(1, [595, 842])),
    await run('smaller side', createScannedPdf(1, [100, 20000]), { maxSide: 500 }),
    await run('invalid', Buffer.from('not a PDF')),
  ];
  process.send?.(results);
}

main().catch((error: Error) => {
  console.error(error);
  process.exitCode = 1;
});

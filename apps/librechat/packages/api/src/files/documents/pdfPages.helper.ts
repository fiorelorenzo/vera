import { renderPdfPages } from './pdfPages';

export interface PdfPagesResult {
  name: string;
  pages?: { page: number; mimeType: string; jpeg: boolean; chars: number }[];
  totalPages?: number;
  error?: string;
}

/** A valid PDF whose pages hold one picture and no text: what a scanner makes. */
export function createScannedPdf(pageCount: number): Buffer {
  const pageIds = Array.from({ length: pageCount }, (_, index) => 5 + index);
  const content = 'q 200 0 0 100 0 0 cm /Im0 Do Q';
  const hex = '80'.repeat(64);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${hex.length + 1} >>\nstream\n${hex}>\nendstream`,
    ...pageIds.map(
      () =>
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 3 0 R >>',
    ),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const startXref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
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
    await run('invalid', Buffer.from('not a PDF')),
  ];
  process.send?.(results);
}

main().catch((error: Error) => {
  console.error(error);
  process.exitCode = 1;
});

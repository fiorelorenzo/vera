import { attachedScanPictures, hasTextLayer } from './scan';
import { createScannedPdf, createTextPdf } from './pdfFixtures.helper';

export interface ScanResults {
  textLayer: { scan: boolean | string; text: boolean | string; invalid: boolean | string };
  scanPictures: { kinds: string[]; note: string; jpeg: boolean } | null;
  textPictures: null | unknown[];
  scanPagesShown: string;
  secondCallIsTheFirst: boolean;
}

const settle = async (run: () => Promise<boolean>): Promise<boolean | string> => {
  try {
    return await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

async function main(): Promise<void> {
  const scan = createScannedPdf(1);
  const manyPages = createScannedPdf(14);
  const text = createTextPdf('IBAN IT60X0542811101000000123456');

  const first = await attachedScanPictures(scan, 'invoice scan.pdf');
  const second = await attachedScanPictures(scan, 'invoice scan.pdf');
  const many = await attachedScanPictures(manyPages, 'contract.pdf');
  const results: ScanResults = {
    textLayer: {
      scan: await settle(() => hasTextLayer(scan)),
      text: await settle(() => hasTextLayer(text)),
      invalid: await settle(() => hasTextLayer(Buffer.from('not a PDF'))),
    },
    scanPictures: first && {
      kinds: first.map((part) => part.type),
      note: first[0].type === 'text' ? first[0].text : '',
      jpeg:
        first[1].type === 'image_url' &&
        Buffer.from(first[1].image_url.url.split(',')[1], 'base64')
          .subarray(0, 3)
          .equals(Buffer.from([0xff, 0xd8, 0xff])),
    },
    textPictures: await attachedScanPictures(text, 'invoice.pdf'),
    scanPagesShown: many?.[0].type === 'text' ? many[0].text : '',
    secondCallIsTheFirst: first === second,
  };
  process.send?.(results);
}

main().catch((error: Error) => {
  console.error(error);
  process.exitCode = 1;
});

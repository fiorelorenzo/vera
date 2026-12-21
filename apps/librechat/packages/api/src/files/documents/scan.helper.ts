import { logger } from '@librechat/data-schemas';
import { attachedScanPictures, hasTextLayer, newScanBudget } from './scan';
import { createScannedPdf, createTextPdf, jpegSize } from './pdfFixtures.helper';

export interface ScanResults {
  textLayer: { scan: boolean | string; text: boolean | string; invalid: boolean | string };
  scanPictures: { kinds: string[]; note: string; jpeg: boolean } | null;
  textPictures: null | unknown[];
  scanPagesShown: string;
  secondNote: string;
  samePicturesForAnotherName: boolean;
  tallPictureSides: number[];
  budget: { firstPages: number; secondIsNull: boolean; leftOver: number };
  brokenTwice: { first: unknown; second: unknown; warnings: number };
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
  const second = await attachedScanPictures(scan, 'someone else.pdf');
  const tall = await attachedScanPictures(createScannedPdf(1, [100, 20000]), 'receipt.pdf');
  const budget = newScanBudget();
  budget.pages = 3;
  const firstOfTwo = await attachedScanPictures(manyPages, 'a.pdf', budget);
  const secondOfTwo = await attachedScanPictures(scan, 'b.pdf', budget);
  const warnings: string[] = [];
  (logger as unknown as { warn: (message: string) => void }).warn = (message) => {
    warnings.push(message);
  };
  const broken = Buffer.from('not a PDF');
  const brokenFirst = await attachedScanPictures(broken, 'broken.pdf');
  const brokenSecond = await attachedScanPictures(broken, 'broken.pdf');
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
    secondNote: second?.[0].type === 'text' ? second[0].text : '',
    samePicturesForAnotherName:
      first != null &&
      second != null &&
      JSON.stringify(first.slice(1)) === JSON.stringify(second.slice(1)),
    tallPictureSides: (tall ?? []).flatMap((part) => {
      const size =
        part.type === 'image_url'
          ? jpegSize(Buffer.from(part.image_url.url.split(',')[1], 'base64'))
          : null;
      return size ? [Math.max(size.width, size.height)] : [];
    }),
    budget: {
      firstPages: (firstOfTwo ?? []).filter((part) => part.type === 'image_url').length,
      secondIsNull: secondOfTwo === null,
      leftOver: budget.pages,
    },
    brokenTwice: { first: brokenFirst, second: brokenSecond, warnings: warnings.length },
  };
  process.send?.(results);
}

main().catch((error: Error) => {
  console.error(error);
  process.exitCode = 1;
});

import path from 'node:path';
import { fork } from 'node:child_process';
import type { PdfPagesResult } from './pdfPages.helper';

/** Native Node preserves pdf.js's ESM import without changing the workspace's CJS Jest setup. */
function renderInSubprocess(): Promise<PdfPagesResult[]> {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'pdfPages.helper.ts'), [], {
      execArgv: ['-r', 'ts-node/register/transpile-only'],
      env: {
        ...process.env,
        TS_NODE_PROJECT: path.join(__dirname, '../../../tsconfig.json'),
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        }),
      },
      silent: true,
    });
    let results: PdfPagesResult[] | undefined;
    let diagnostics = '';
    child.stdout?.on('data', (chunk: Buffer) => (diagnostics += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (diagnostics += chunk.toString()));
    child.on('message', (message: PdfPagesResult[]) => (results = message));
    child.once('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || results == null) {
        reject(new Error(`PDF subprocess failed (${signal ?? code}): ${diagnostics}`));
        return;
      }
      resolve(results);
    });
  });
}

describe('renderPdfPages on a PDF with no text layer', () => {
  let results: Record<string, PdfPagesResult>;

  beforeAll(async () => {
    results = Object.fromEntries((await renderInSubprocess()).map((r) => [r.name, r]));
  }, 30000);

  it('draws every page as a JPEG, in order', () => {
    expect(results.all.error).toBeUndefined();
    expect(results.all.totalPages).toBe(3);
    expect(results.all.pages?.map((p) => p.page)).toEqual([1, 2, 3]);
    for (const page of results.all.pages ?? []) {
      expect(page.mimeType).toBe('image/jpeg');
      expect(page.jpeg).toBe(true);
    }
  });

  it('stops at the page limit but still reports how many pages the PDF has', () => {
    expect(results.capped.pages?.map((p) => p.page)).toEqual([1, 2]);
    expect(results.capped.totalPages).toBe(3);
  });

  it('returns no page when not even the first fits the budget, instead of an oversized one', () => {
    expect(results['nothing fits'].pages).toEqual([]);
    expect(results['nothing fits'].totalPages).toBe(3);
  });

  it('never draws a page with a side over 2000 px, whatever the shape of its box', () => {
    /* At a fixed 1400 px width a 100 x 20000 box was 1400 x 280000 px: a 1.5 GB canvas, then a failure. */
    for (const name of ['tall', 'wide', 'normal']) {
      const [page] = results[name].pages ?? [];
      expect(results[name].error).toBeUndefined();
      expect(Math.max(page.width ?? 0, page.height ?? 0)).toBeLessThanOrEqual(2000);
    }
    expect(results.tall.pages?.[0]).toMatchObject({ height: 2000 });
  });

  it('keeps the width ladder for an ordinary page, and takes the side limit as an option', () => {
    expect(results.normal.pages?.[0]).toMatchObject({ width: 1400 });
    expect(results['smaller side'].pages?.[0]).toMatchObject({ height: 500 });
  });

  it('rejects a file that is not a PDF', () => {
    expect(results.invalid.error).toMatch(/Invalid PDF/);
  });
});

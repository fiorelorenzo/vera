import path from 'node:path';
import { fork } from 'node:child_process';
import type { ScanResults } from './scan.helper';

/** Native Node preserves pdf.js's ESM import without changing the workspace's CJS Jest setup. */
function runInSubprocess(): Promise<ScanResults> {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'scan.helper.ts'), [], {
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
    let results: ScanResults | undefined;
    let diagnostics = '';
    child.stdout?.on('data', (chunk: Buffer) => (diagnostics += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (diagnostics += chunk.toString()));
    child.on('message', (message: ScanResults) => (results = message));
    child.once('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), 40000);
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

describe('telling a scan from a PDF with text, and showing a scan as pictures', () => {
  let results: ScanResults;

  beforeAll(async () => {
    results = await runInSubprocess();
  }, 50000);

  it('finds no text layer in a scan and one in a PDF that has text', () => {
    expect(results.textLayer.scan).toBe(false);
    expect(results.textLayer.text).toBe(true);
  });

  it('rejects a file that is not a PDF, so the caller can leave it to its own reader', () => {
    expect(results.textLayer.invalid).toMatch(/Invalid PDF/);
  });

  it('shows a scan as a line saying what it is, then its pages as JPEG pictures', () => {
    expect(results.scanPictures?.kinds).toEqual(['text', 'image_url']);
    expect(results.scanPictures?.jpeg).toBe(true);
    expect(results.scanPictures?.note).toBe(
      'The attached PDF "invoice scan.pdf" has no text layer (it is a scan). Its page follows this note as a picture: read it there.',
    );
  });

  it('leaves a PDF with text alone: the provider reads its text layer', () => {
    expect(results.textPictures).toBeNull();
  });

  it('says how many of its pages a long scan shows', () => {
    expect(results.scanPagesShown).toContain(
      'Its first 10 of 14 pages follow this note as pictures',
    );
  });

  it('draws a scan once and serves the next turn from what it held', () => {
    expect(results.secondCallIsTheFirst).toBe(true);
  });
});

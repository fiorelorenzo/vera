/**
 * Where an upload goes that has no text to extract (`scanUploads.js`), apart from the pipeline that stores it:
 * which uploads the model reads as themselves, which are left to their own readers, and what is said when a file
 * cannot be kept as text.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  /** A policy is active when the config names one: the rules themselves are covered in `packages/api`. */
  hasActiveFileFieldPolicy: jest.fn((filters) => filters?.files?.pii != null),
  /** A PDF has a text layer when it says so: the reader itself is covered in `packages/api` against real files. */
  hasTextLayer: jest.fn(async (buffer) => {
    if (buffer.toString().includes('not a pdf')) {
      throw new Error('Invalid PDF structure.');
    }
    return buffer.toString().includes('has text');
  }),
}));

const { EToolResources } = require('librechat-data-provider');
const { hasTextLayer } = require('@librechat/api');
const { routeScanUpload, noTextSentence } = require('./scanUploads');

let dir;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-uploads-'));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const upload = (name, mimetype, content = '') => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { path: file, originalname: name, mimetype, size: content.length };
};

const context = EToolResources.context;
const route = (file, overrides = {}) =>
  routeScanUpload({
    file,
    appConfig: {},
    messageAttachment: true,
    toolResource: context,
    plainPath: 'provider',
    ...overrides,
  });

describe('routeScanUpload', () => {
  it('sends a scanned PDF attached to a message on to the model', async () => {
    await expect(route(upload('scan.pdf', 'application/pdf', 'picture only'))).resolves.toBe(
      'provider',
    );
  });

  it('sends a photo attached to a message on to the model', async () => {
    await expect(route(upload('form.jpg', 'image/jpeg', 'jpeg'))).resolves.toBe('provider');
  });

  it('leaves a PDF with text to the extractor', async () => {
    await expect(route(upload('text.pdf', 'application/pdf', 'has text'))).resolves.toBeNull();
  });

  it('does not read a PDF larger than a provider takes into memory to look at it', async () => {
    const huge = {
      ...upload('huge.pdf', 'application/pdf', 'picture only'),
      size: 33 * 1024 * 1024,
    };
    await expect(route(huge)).resolves.toBeNull();
    expect(hasTextLayer).not.toHaveBeenCalled();
  });

  it('leaves a PDF it cannot open to the reader that will say why', async () => {
    await expect(route(upload('broken.pdf', 'application/pdf', 'not a pdf'))).resolves.toBeNull();
  });

  it('leaves a document that is not a PDF alone', async () => {
    const docx = upload(
      'a.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    await expect(route(docx)).resolves.toBeNull();
  });

  it('leaves the plain upload and every tool destination alone', async () => {
    const scan = upload('scan.pdf', 'application/pdf', 'picture only');
    for (const toolResource of [
      undefined,
      EToolResources.file_search,
      EToolResources.execute_code,
    ]) {
      await expect(route(scan, { toolResource })).resolves.toBeNull();
    }
  });

  it('leaves a scan to the OCR service an installation configured', async () => {
    const scan = upload('scan.pdf', 'application/pdf', 'picture only');
    await expect(
      route(scan, { appConfig: { ocr: { strategy: 'mistral_ocr' } } }),
    ).resolves.toBeNull();
  });

  it.each([
    ['scan.pdf', 'application/pdf', 'picture only'],
    ['form.jpg', 'image/jpeg', 'jpeg'],
  ])(
    'says in plain words why %s cannot be kept on an agent, which holds text only',
    async (name, type, content) => {
      await expect(
        route(upload(name, type, content), { messageAttachment: false }),
      ).rejects.toThrow(noTextSentence(name));
    },
  );
});

describe('routeScanUpload under a content filter', () => {
  const filters = { files: { pii: {} } };

  it('does not send a scan on uninspected: it stays on the extraction path, which says it has no text', async () => {
    const scan = upload('scan.pdf', 'application/pdf', 'picture only');
    await expect(route(scan, { appConfig: { filters } })).rejects.toThrow(
      noTextSentence('scan.pdf'),
    );
  });

  it('does not send a photo on uninspected either', async () => {
    await expect(
      route(upload('form.jpg', 'image/jpeg', 'jpeg'), { appConfig: { filters } }),
    ).resolves.toBeNull();
  });
});

describe('routeScanUpload where the endpoint cannot read the file as itself', () => {
  const text = { plainPath: 'text' };

  it('says why a scanned PDF cannot be read, instead of storing it for an endpoint that would drop it', async () => {
    const scan = upload('scan.pdf', 'application/pdf', 'picture only');
    await expect(route(scan, text)).rejects.toThrow(noTextSentence('scan.pdf'));
  });

  it('leaves a photo to its own reader, which may be a text extraction the administrator set up', async () => {
    await expect(route(upload('form.jpg', 'image/jpeg', 'jpeg'), text)).resolves.toBeNull();
  });

  it('leaves a scan to the RAG text extraction an installation configured', async () => {
    process.env.RAG_API_URL = 'http://rag.invalid';
    try {
      await expect(
        route(upload('scan.pdf', 'application/pdf', 'picture only'), text),
      ).resolves.toBeNull();
    } finally {
      delete process.env.RAG_API_URL;
    }
  });

  it('still leaves a PDF with text to the extractor', async () => {
    await expect(
      route(upload('text.pdf', 'application/pdf', 'has text'), text),
    ).resolves.toBeNull();
  });
});

describe('noTextSentence', () => {
  it('names the file and the way out, and no OCR service', () => {
    expect(noTextSentence('invoice.pdf')).toBe(
      '"invoice.pdf" has no text that can be read from it. Attach it to a message instead, and the model will look at it.',
    );
  });
});

/**
 * What a person's own attachment becomes for the model in an agent chat: a scanned PDF, a phone photo of a form
 * and a PDF with a text layer, each attached the two ways the attach menu offers (the plain upload, which sends the
 * file on, and "Upload as Text", which extracts it), on the two provider families the product runs (a Claude plan
 * through the subscription proxy, which is a custom endpoint speaking Anthropic Messages, and Bedrock).
 *
 * Only the edges are faked: the database, the file mockStorage (in memory) and the app config. The upload goes through
 * `processAgentFileUpload` / `processImageFile` as the routes call them, the stored record is read back by the real
 * `BaseClient.processAttachments` with the routing the turn resolves for the agent, and the encoders are the
 * package's own, so what is asserted is what the provider is handed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('~/db/connect');
jest.mock('~/server/services/Config', () => ({
  checkCapability: jest.fn().mockResolvedValue(true),
  getAppConfig: jest.fn().mockResolvedValue({ paths: { uploads: '/tmp' }, fileStrategy: 'local' }),
}));
jest.mock('~/server/utils/getFileStrategy', () => ({
  getFileStrategy: jest.fn().mockReturnValue('local'),
}));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('~/server/controllers/assistants/v2', () => ({
  addResourceFileId: jest.fn(),
  deleteResourceFileId: jest.fn(),
}));
jest.mock('~/server/controllers/assistants/helpers', () => ({ getOpenAIClient: jest.fn() }));
jest.mock('~/server/utils/queue', () => ({ LB_QueueAsyncCall: jest.fn() }));
jest.mock('~/server/services/Files/Audio/STTService', () => ({
  STTService: { getInstance: jest.fn() },
}));
jest.mock('~/server/services/Files/VectorDB/crud', () => ({ uploadVectors: jest.fn() }));
jest.mock('~/server/utils', () => ({
  determineFileType: jest.fn(),
}));

/**
 * pdf.js is an ES module that the CJS jest transform cannot load, so it is replaced by a reader of the two fixture shapes:
 * a PDF with a font has one line of text (the one in its content stream), one without has none, and a page draws as a JPEG.
 */
jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: ({ data }) => {
    const source = Buffer.from(data).toString('latin1');
    const line = /\(([^)]*)\) Tj/.exec(source)?.[1];
    const page = {
      getViewport: ({ scale }) => ({ width: 200 * scale, height: 100 * scale }),
      render: () => ({ promise: Promise.resolve() }),
      getTextContent: async () => ({ items: line ? [{ str: line }] : [] }),
      cleanup: () => undefined,
    };
    return {
      promise: Promise.resolve({
        numPages: 1,
        canvasFactory: {
          create: () => ({
            canvas: { toBuffer: () => Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43]) },
            context: {},
          }),
          destroy: () => undefined,
        },
        getPage: async () => page,
        destroy: async () => undefined,
      }),
    };
  },
}));

/** The file mockRecords the upload wrote, by file id: what `db.createFile` was handed. */
const mockRecords = new Map();
jest.mock('~/models', () => ({
  User: jest.fn(),
  Key: jest.fn(),
  Session: jest.fn(),
  Balance: jest.fn(),
  Transaction: jest.fn(),
  getMessages: jest.fn().mockResolvedValue([]),
  saveMessage: jest.fn(),
  getConvo: jest.fn(),
  saveConvo: jest.fn(),
  getFiles: jest.fn(),
  updateFileUsage: jest.fn(),
  deleteFiles: jest.fn(),
  getAgent: jest.fn().mockResolvedValue(null),
  addAgentResourceFile: jest.fn().mockResolvedValue({}),
  findFileById: jest.fn(async (id) => mockRecords.get(id) ?? null),
  createFile: jest.fn(async (info) => {
    mockRecords.set(info.file_id, info);
    return info;
  }),
}));

/** The bytes the in-memory mockStorage holds, by the path it handed back. */
const mockStorage = new Map();
jest.mock('~/server/services/Files/strategies', () => {
  const { parseDocument } = require('@librechat/api');
  const sharp = require('sharp');
  const { Readable: Stream } = require('stream');
  const fsp = require('fs');
  return {
    getStrategyFunctions: (source) => {
      if (source === 'document_parser') {
        return { handleFileUpload: parseDocument };
      }
      return {
        handleFileUpload: async ({ file, file_id }) => {
          const bytes = await fsp.promises.readFile(file.path);
          const filepath = `/uploads/${file_id}-${file.originalname}`;
          mockStorage.set(filepath, bytes);
          return { bytes: bytes.length, filename: file.originalname, filepath };
        },
        handleImageUpload: async ({ file, file_id }) => {
          const { data, info } = await sharp(file.path)
            .webp()
            .toBuffer({ resolveWithObject: true });
          const filepath = `/images/${file_id}-${file.originalname}.webp`;
          mockStorage.set(filepath, data);
          return { bytes: data.length, filepath, width: info.width, height: info.height };
        },
        getDownloadStream: async (_req, filepath) => Stream.from([mockStorage.get(filepath)]),
        prepareImagePayload: async (_req, file) => [
          file,
          mockStorage.get(file.filepath).toString('base64'),
        ],
        deleteFile: jest.fn(),
      };
    },
  };
});

const sharp = require('sharp');
const {
  EModelEndpoint,
  EToolResources,
  FileSources,
  mergeFileConfig,
} = require('librechat-data-provider');
const { resolveTurnDeliveryRouting } = require('@librechat/api');
const { FakeClient } = require('~/app/clients/specs/FakeClient');
const { encodeAndFormat } = require('~/server/services/Files/images/encode');
const { processAgentFileUpload, processImageFile } = require('./process');

const IBAN = 'IT60X0542811101000000123456';

/** A one-page PDF whose only content is a line of text in Helvetica: a PDF a person exports, with a text layer. */
const textPdf = (line) => {
  const content = `BT /F1 14 Tf 20 60 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 3 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  return assemblePdf(objects);
};

/** A one-page PDF that is a picture and nothing else, as a scanner makes it. */
const scannedPdf = () => {
  const content = 'q 200 0 0 100 0 0 cm /Im0 Do Q';
  const hex = '80'.repeat(64);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${hex.length + 1} >>\nstream\n${hex}>\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 3 0 R >>',
  ];
  return assemblePdf(objects);
};

function assemblePdf(objects) {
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

/** A phone photo of a form: a JPEG, not a document. */
const photo = () =>
  sharp({ create: { width: 640, height: 480, channels: 3, background: '#f4f1e8' } })
    .composite([
      {
        input: Buffer.from(
          `<svg width="640" height="480" xmlns="http://www.w3.org/2000/svg"><text x="30" y="80" font-size="28">IBAN ${IBAN}</text></svg>`,
        ),
      },
    ])
    .jpeg()
    .toBuffer();

const FILES = {
  scan: { name: 'invoice-scan.pdf', type: 'application/pdf', bytes: () => scannedPdf() },
  photo: { name: 'form.jpg', type: 'image/jpeg', bytes: () => photo() },
  text: { name: 'invoice.pdf', type: 'application/pdf', bytes: () => textPdf(`IBAN ${IBAN}`) },
};

/** The two provider families. `endpoint` is what the upload and the turn route by; `provider` is the client the turn runs on. */
const PROVIDERS = {
  /** A Claude plan: a custom endpoint named by the provider's id that speaks Anthropic Messages to the proxy. */
  anthropic: { endpoint: 'claude-plan', provider: 'anthropic', model: 'claude-sonnet-5-5' },
  /** An endpoint that takes no PDF as a document (Azure without the Responses API): the plain upload of a PDF is text there. */
  azure: { endpoint: EModelEndpoint.azureOpenAI, provider: 'azureOpenAI', model: 'gpt-4o' },
  bedrock: {
    endpoint: EModelEndpoint.bedrock,
    provider: 'bedrock',
    model: 'eu.anthropic.claude-sonnet-5-5-v1:0',
  },
};

const appConfig = (fileConfig = {}) => ({
  fileConfig,
  fileStrategy: 'local',
  imageOutputType: 'webp',
  ocr: undefined,
  endpoints: { custom: [{ name: 'claude-plan', provider: 'anthropic' }] },
});

let tmp;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scans-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let counter = 0;
const respond = () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return res;
};

/**
 * One attachment, the way a chat does it: `how` is `upload` (the attach menu's plain entry) or `text` ("Upload as Text").
 * Returns the upload's error (or null), the record it stored, and what the turn hands the provider for it.
 */
async function attach({ file, how, on, permanent = false, fileConfig }) {
  const spec = FILES[file];
  const target = PROVIDERS[on];
  const bytes = await spec.bytes();
  const diskPath = path.join(tmp, `upload-${++counter}`);
  fs.writeFileSync(diskPath, bytes);
  const file_id = `file-${counter}`;
  const req = {
    user: { id: 'user-1', tenantId: 'tenant-a' },
    file: {
      path: diskPath,
      size: bytes.length,
      originalname: spec.name,
      filename: path.basename(diskPath),
      mimetype: spec.type,
    },
    body: { endpoint: 'agents', model: target.model },
    config: appConfig(fileConfig),
  };
  const metadata = {
    file_id,
    agent_id: 'agent-1',
    endpoint: 'agents',
    effectiveEndpoint: target.endpoint,
    ...(permanent ? {} : { message_file: 'true' }),
    ...(how === 'text' ? { tool_resource: EToolResources.context } : {}),
  };
  const isPhoto = spec.type.startsWith('image/');
  let error = null;
  try {
    /* `/files` sends a PDF to the agent upload; `/files/images` sends a photo there only when it has a destination. */
    if (isPhoto && how === 'upload' && !permanent) {
      await processImageFile({ req, res: respond(), metadata });
    } else {
      await processAgentFileUpload({ req, res: respond(), metadata });
    }
  } catch (err) {
    error = err;
  }
  const record = mockRecords.get(file_id) ?? null;
  if (!record) {
    return { error, record, message: null };
  }

  const endpointOfTurn = target.endpoint;
  const agent = { provider: target.provider, endpoint: target.endpoint, model: target.model };
  const client = new FakeClient('key', {
    endpoint: target.endpoint,
    req,
    agent: {
      ...agent,
      deliveryRouting: resolveTurnDeliveryRouting({ agent, config: req.config }),
    },
    modelOptions: { model: target.model },
  });
  /* The agents client's own reading of a picture: the encoder, with the provider and endpoint of the turn. */
  client.addImageURLs = async (target, attachments, onMissingFile) => {
    const { files, image_urls } = await encodeAndFormat(
      req,
      attachments,
      { provider: agent.provider, endpoint: endpointOfTurn, onMissingFile },
      'agents',
    );
    target.image_urls = image_urls.length ? image_urls : undefined;
    return files;
  };
  const message = {};
  const stored = { ...record, file_id, source: record.source ?? FileSources.local };
  await client.processAttachments(message, [stored]);
  await client.addFileContextToMessage(message, [stored]);
  return { error, record, message };
}

/** What the provider is handed for an attachment, in words a reader can check. A line of text that says what pictures are is not counted as content. */
const handed = (message) => {
  const out = [];
  for (const part of message.documents ?? []) {
    if (part.type === 'document') {
      out.push('pdf document');
    } else if (part.type === 'image_url') {
      out.push('picture');
    } else if (part.type !== 'text') {
      out.push(part.type);
    }
  }
  for (let i = 0; i < (message.image_urls ?? []).length; i++) {
    out.push('picture');
  }
  if (message.fileContext?.includes(IBAN)) {
    out.push('text');
  }
  return out;
};

/** The line a provider that gets pictures of a scan is told first. */
const noteOf = (message) => (message.documents ?? []).find((part) => part.type === 'text')?.text;

describe('a scanned PDF, a phone photo and a text PDF attached to a chat', () => {
  beforeEach(() => {
    mockRecords.clear();
    mockStorage.clear();
    mergeFileConfig({});
  });

  describe.each(['anthropic', 'bedrock'])('on %s', (on) => {
    describe('the plain upload', () => {
      it('hands the provider a scanned PDF it can read', async () => {
        const { error, message } = await attach({ file: 'scan', how: 'upload', on });
        expect(error).toBeNull();
        /* Anthropic reads a PDF page by page, text or not. Bedrock's Converse document is the text layer only, which a scan does not have. */
        expect(handed(message)).toEqual(on === 'anthropic' ? ['pdf document'] : ['picture']);
        if (on === 'bedrock') {
          expect(noteOf(message)).toContain('has no text layer (it is a scan)');
        }
      });

      it('hands the provider a phone photo as a picture', async () => {
        const { error, message } = await attach({ file: 'photo', how: 'upload', on });
        expect(error).toBeNull();
        expect(handed(message)).toEqual(['picture']);
      });

      it('hands the provider a text PDF as a document', async () => {
        const { error, message } = await attach({ file: 'text', how: 'upload', on });
        expect(error).toBeNull();
        expect(handed(message)).toEqual(['pdf document']);
      });
    });

    describe('"Upload as Text"', () => {
      it('reads a scanned PDF instead of refusing it', async () => {
        const { error, record, message } = await attach({ file: 'scan', how: 'text', on });
        expect(error).toBeNull();
        /* The person's choice of text extraction is kept on the record, and the file is stored to be sent on as itself. */
        expect(record).toMatchObject({
          llmDeliveryPath: 'provider',
          context: 'message_attachment',
          metadata: { destinationChosen: true },
        });
        expect(record.text).toBeUndefined();
        expect(handed(message)).toEqual(on === 'anthropic' ? ['pdf document'] : ['picture']);
        if (on === 'bedrock') {
          expect(noteOf(message)).toContain('has no text layer (it is a scan)');
        }
      });

      it('reads a phone photo instead of refusing it', async () => {
        const { error, message } = await attach({ file: 'photo', how: 'text', on });
        expect(error).toBeNull();
        expect(handed(message)).toEqual(['picture']);
      });

      it('still sends the text of a text PDF, as text', async () => {
        const { error, message } = await attach({ file: 'text', how: 'text', on });
        expect(error).toBeNull();
        expect(handed(message)).toEqual(['text']);
        expect(message.fileContext).toContain(IBAN);
      });
    });
  });

  describe('where the endpoint would not read the file as itself', () => {
    it('does not store a scan for an endpoint that takes no PDF: the person is told, as before', async () => {
      const { error, record } = await attach({ file: 'scan', how: 'text', on: 'azure' });
      expect(error?.message).toBe(
        '"invoice-scan.pdf" has no text that can be read from it. Attach it to a message instead, and the model will look at it.',
      );
      expect(record).toBeNull();
    });

    it("keeps an administrator's routing of PDFs to text: a scan is refused, not sent on", async () => {
      const fileConfig = { defaultLLMDeliveryPath: { overrides: { 'application/pdf': 'text' } } };
      const { error, record } = await attach({
        file: 'scan',
        how: 'text',
        on: 'anthropic',
        fileConfig,
      });
      expect(error?.message).toContain('has no text that can be read from it');
      expect(record).toBeNull();
    });

    it('still reads the text of a PDF with text there', async () => {
      const { error, message } = await attach({ file: 'text', how: 'text', on: 'azure' });
      expect(error).toBeNull();
      expect(handed(message)).toEqual(['text']);
    });
  });

  describe('a file kept on an agent, where only text can be kept', () => {
    it.each(['scan', 'photo'])('says in plain words why a %s cannot be kept', async (file) => {
      const { error } = await attach({ file, how: 'text', on: 'anthropic', permanent: true });
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toMatch(/OCR|image-based|No text found|extractor/i);
      expect(error.message).toContain(FILES[file].name);
    });
  });
});

/**
 * A tool call names a file of the conversation as `attachments: [{ "file_id": ... }]` and the head
 * sends the file itself (LOR-911). Storage and the database are the specs' fakes: what is under test
 * is which file is read (only the person's own), what the server receives, and that a call is
 * refused rather than sent without its file.
 */
const { Readable } = require('stream');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const {
  MAX_ATTACHED_BYTES,
  ConversationFileError,
  attachConversationFiles,
  attachedFilesNote,
} = require('./mcpFileAttachments');

const PLAN = { origin: 'http://127.0.0.1:8771', prefixes: ['/attachments/'] };
const USER = { id: 'user-1', tenantId: 'tenant-a' };
const DEED = Buffer.from('%PDF-1.4 deed of incorporation');

const makeDeps = (records, messages = []) => {
  const reads = [];
  const deps = {
    FileSources: { text: 'text', local: 'local' },
    /** The conversation's messages that list a file, filtered the way the resolver asks. */
    getMessages: jest.fn(async (filter) =>
      messages.filter(
        (message) =>
          message.conversationId === filter.conversationId &&
          message.user === filter.user &&
          [...(message.files ?? []), ...(message.attachments ?? [])].some((file) =>
            filter.$or.some((clause) => Object.values(clause)[0] === file.file_id),
          ),
      ),
    ),
    getFiles: jest.fn(async (filter) =>
      records.filter((record) =>
        filter._id !== undefined
          ? record._id === filter._id
          : record.file_id === filter.file_id && record.user === filter.user,
      ),
    ),
    getStrategyFunctions: (source) =>
      source === 'local'
        ? {
            getDownloadStream: async (_req, filepath) => {
              reads.push(filepath);
              return Readable.from([DEED]);
            },
          }
        : {},
  };
  return { deps, reads };
};

const deed = {
  _id: 'r1',
  file_id: 'f-deed',
  user: 'user-1',
  tenantId: 'tenant-a',
  conversationId: 'conv-a',
  filename: 'Atto costitutivo e statuto.pdf',
  type: 'application/pdf',
  source: 'local',
  filepath: '/uploads/user-1/f-deed__Atto_costitutivo_e_statuto.pdf',
  bytes: DEED.length,
};

const attach = (toolArguments, deps, { user = USER, requestFiles } = {}) =>
  attachConversationFiles({
    toolArguments,
    plan: PLAN,
    user,
    conversationId: 'conv-a',
    requestFiles,
    deps,
    getAppConfig: async () => ({}),
  });

describe('attachConversationFiles', () => {
  it('sends the bytes, name and type of the person’s own file in place of its id', async () => {
    const { deps, reads } = makeDeps([deed]);
    const result = await attach(
      {
        to: 'someone@example.com',
        attachments: [{ file_id: 'f-deed' }, { url: 'https://example.com/a.pdf' }],
      },
      deps,
    );

    expect(result).toEqual({
      to: 'someone@example.com',
      attachments: [
        {
          filename: 'Atto costitutivo e statuto.pdf',
          mime_type: 'application/pdf',
          content: DEED.toString('base64'),
        },
        { url: 'https://example.com/a.pdf' },
      ],
    });
    expect(deps.getFiles).toHaveBeenCalledWith({ file_id: 'f-deed', user: 'user-1' });
    expect(reads).toEqual([deed.filepath]);
  });

  it('keeps a name and an inline id the model gave', async () => {
    const { deps } = makeDeps([deed]);
    const result = await attach(
      { attachments: [{ file_id: 'f-deed', filename: 'Statuto.pdf', content_id: 'logo' }] },
      deps,
    );
    expect(result.attachments[0]).toMatchObject({
      filename: 'Statuto.pdf',
      content_id: 'logo',
      mime_type: 'application/pdf',
    });
  });

  it('reads a text-only file from its record', async () => {
    const note = {
      ...deed,
      _id: 'r2',
      file_id: 'f-note',
      source: 'text',
      type: 'text/plain',
      text: 'ciao',
    };
    const { deps, reads } = makeDeps([note]);
    const result = await attach({ attachments: [{ file_id: 'f-note' }] }, deps);
    expect(Buffer.from(result.attachments[0].content, 'base64').toString()).toBe('ciao');
    expect(reads).toEqual([]);
  });

  it.each([
    ['an id that does not exist', [deed], { file_id: 'f-missing' }],
    ["another person's file", [{ ...deed, user: 'user-2' }], { file_id: 'f-deed' }],
    ['a file of another tenant', [{ ...deed, tenantId: 'tenant-b' }], { file_id: 'f-deed' }],
    [
      "the person's own file of another conversation",
      [{ ...deed, conversationId: 'conv-b' }],
      { file_id: 'f-deed' },
    ],
  ])('refuses %s as not found, and the call is not sent', async (_label, records, entry) => {
    const { deps, reads } = makeDeps(records);
    await expect(attach({ attachments: [entry] }, deps)).rejects.toThrow(
      /no file of this conversation has the id/,
    );
    expect(reads).toEqual([]);
  });

  it('sends a file the person attached here: to this turn, or to an earlier message of this conversation', async () => {
    const upload = { ...deed, _id: 'r3', file_id: 'f-up', conversationId: undefined };
    const thisTurn = makeDeps([upload]);
    await expect(
      attach({ attachments: [{ file_id: 'f-up' }] }, thisTurn.deps, {
        requestFiles: [{ file_id: 'f-up' }],
      }),
    ).resolves.toMatchObject({ attachments: [{ filename: deed.filename }] });

    const earlier = makeDeps(
      [upload],
      [{ conversationId: 'conv-a', user: 'user-1', files: [{ file_id: 'f-up' }] }],
    );
    await expect(
      attach({ attachments: [{ file_id: 'f-up' }] }, earlier.deps),
    ).resolves.toMatchObject({ attachments: [{ filename: deed.filename }] });

    const elsewhere = makeDeps(
      [upload],
      [{ conversationId: 'conv-b', user: 'user-1', files: [{ file_id: 'f-up' }] }],
    );
    await expect(attach({ attachments: [{ file_id: 'f-up' }] }, elsewhere.deps)).rejects.toThrow(
      /no file of this conversation has the id/,
    );
  });

  it.each([
    ['a link beside the id', { file_id: 'f-deed', url: 'https://example.com/x' }, /also "url"/],
    ['an empty id', { file_id: ' ' }, /file_id must be the id/],
    [
      'a file larger than a call carries',
      { file_id: 'f-big' },
      /larger than what one call can carry/,
    ],
  ])('refuses %s', async (_label, entry, message) => {
    const big = { ...deed, file_id: 'f-big', bytes: MAX_ATTACHED_BYTES + 1 };
    const { deps } = makeDeps([deed, big]);
    const refusal = attach({ attachments: [entry] }, deps);
    await expect(refusal).rejects.toBeInstanceOf(ConversationFileError);
    await expect(refusal).rejects.toThrow(message);
  });

  it('refuses a file whose storage cannot be read back', async () => {
    const { deps } = makeDeps([{ ...deed, source: 'openai' }]);
    await expect(attach({ attachments: [{ file_id: 'f-deed' }] }, deps)).rejects.toThrow(
      /cannot read it back/,
    );
  });

  it('leaves the arguments as they are without a plan, an attachments list or a reference', async () => {
    const { deps } = makeDeps([deed]);
    const plain = { attachments: [{ url: 'https://example.com/a.pdf' }] };
    expect(await attach(plain, deps)).toBe(plain);
    const noList = { body: 'hi' };
    expect(await attach(noList, deps)).toBe(noList);
    const reference = { attachments: [{ file_id: 'f-deed' }] };
    expect(
      await attachConversationFiles({ toolArguments: reference, plan: null, user: USER, deps }),
    ).toBe(reference);
    expect(deps.getFiles).not.toHaveBeenCalled();
  });
});

describe('attachedFilesNote', () => {
  it('names every attached file with its id and says how to send it', () => {
    const note = attachedFilesNote([
      { file_id: 'f-1', filename: 'contratto "finale".pdf', type: 'application/pdf' },
      { file_id: 'f-2', filename: 'foto.png', type: 'image/png' },
      { filename: 'no id' },
    ]);
    expect(note).toContain('{"file_id": "<its id>"}');
    expect(note).toContain('- "contratto  finale .pdf" (application/pdf): file_id "f-1"');
    expect(note).toContain('- "foto.png" (image/png): file_id "f-2"');
    expect(note).not.toContain('no id');
  });

  it('is null when no file has an id', () => {
    expect(attachedFilesNote([])).toBeNull();
    expect(attachedFilesNote([{ filename: 'x' }])).toBeNull();
  });
});

const { resignMessageFiles } = require('../tenantFileLinks');

const ME = { id: 'a'.repeat(24) };
const OTHER = 'b'.repeat(24);
const bucketFile = (id, owner = ME.id) => ({
  file_id: id,
  source: 's3',
  storageKey: `images/${owner}/${id}.png`,
  filepath: `https://files.example.test/images/${owner}/${id}.png?X-Amz-Expires=600`,
});
const refresh = jest.fn(async (file) => `${file.filepath}&fresh=1`);
const deps = { refresh };

let saved;
beforeEach(() => {
  saved = process.env.TENANT_ACCESS;
  process.env.TENANT_ACCESS = JSON.stringify({ owner: 'owner@example.com', roles: [] });
  refresh.mockClear();
});
afterEach(() => {
  if (saved === undefined) {
    delete process.env.TENANT_ACCESS;
  } else {
    process.env.TENANT_ACCESS = saved;
  }
});

describe('resignMessageFiles', () => {
  it('gives every own file of a message that is in the bucket a fresh link, in files and in attachments', async () => {
    const messages = [
      { messageId: 'u', files: [bucketFile('a')] },
      { messageId: 'r', attachments: [bucketFile('b'), bucketFile('c')] },
    ];
    const out = await resignMessageFiles(messages, ME, deps);
    expect(out[0].files[0].filepath).toMatch(/a\.png.*fresh=1$/);
    expect(out[1].attachments.map((f) => f.filepath.endsWith('fresh=1'))).toEqual([true, true]);
    expect(out[1].attachments[1].file_id).toBe('c');
  });

  it('finds the owner in the stored link when the record has no key', async () => {
    const file = bucketFile('a');
    delete file.storageKey;
    const [out] = await resignMessageFiles([{ files: [file] }], ME, deps);
    expect(out.files[0].filepath.endsWith('fresh=1')).toBe(true);
  });

  it('leaves the stored message as it was', async () => {
    const stored = { messageId: 'r', attachments: [bucketFile('b')] };
    const before = stored.attachments[0].filepath;
    const [out] = await resignMessageFiles([stored], ME, deps);
    expect(out).not.toBe(stored);
    expect(stored.attachments[0].filepath).toBe(before);
  });

  it('gives a person whose access ended no fresh link', async () => {
    const messages = [{ messageId: 'r', attachments: [bucketFile('b')] }];
    const out = await resignMessageFiles(messages, { ...ME, accessEndedAt: new Date() }, deps);
    expect(out).toBe(messages);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('gives nobody a fresh link without a signed-in person', async () => {
    const messages = [{ messageId: 'r', attachments: [bucketFile('b')] }];
    expect(await resignMessageFiles(messages, undefined, deps)).toBe(messages);
    expect(await resignMessageFiles(messages, {}, deps)).toBe(messages);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('gives a file of someone else no fresh link, in a message the requester can read', async () => {
    const theirs = bucketFile('t', OTHER);
    const messages = [{ messageId: 'r', files: [theirs], attachments: [bucketFile('b'), theirs] }];
    const [out] = await resignMessageFiles(messages, ME, deps);
    expect(out.files).toBe(messages[0].files);
    expect(out.attachments[1]).toBe(theirs);
    expect(out.attachments[0].filepath.endsWith('fresh=1')).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not touch a file that is not in the bucket, nor a message without files', async () => {
    const local = { file_id: 'l', source: 'local', filepath: `/images/${ME.id}/l.png` };
    const plain = { messageId: 'p', text: 'hi' };
    const withLocal = { messageId: 'w', files: [local], attachments: [local] };
    const out = await resignMessageFiles([plain, withLocal], ME, deps);
    expect(out[0]).toBe(plain);
    expect(out[1]).toBe(withLocal);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes only the bucket files of a mixed list and keeps the order', async () => {
    const local = { file_id: 'l', source: 'local', filepath: `/images/${ME.id}/l.png` };
    const [out] = await resignMessageFiles([{ attachments: [local, bucketFile('b')] }], ME, deps);
    expect(out.attachments[0]).toBe(local);
    expect(out.attachments[1].filepath.endsWith('fresh=1')).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('is the identity with the tenant layer inactive', async () => {
    delete process.env.TENANT_ACCESS;
    const messages = [{ messageId: 'r', attachments: [bucketFile('b')] }];
    expect(await resignMessageFiles(messages, ME, deps)).toBe(messages);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('answers what is not a list as it came', async () => {
    expect(await resignMessageFiles(undefined, ME, deps)).toBeUndefined();
    const one = { messageId: 'x' };
    expect(await resignMessageFiles(one, ME, deps)).toBe(one);
  });
});

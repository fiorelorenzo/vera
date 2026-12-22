jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({
  getAzureContainerClient: jest.fn(),
  getSafeErrorMetadata: (error) => ({ message: error.message }),
}));

const http = require('http');
const { Readable } = require('stream');
const express = require('express');
const request = require('supertest');
const { getAzureContainerClient } = require('@librechat/api');
const { headPath, blobPathOfHeadPath, serveBlobImage } = require('./tenantPrivate');

const blobs = new Map([['images/u1/a b.png', Buffer.from('picture')]]);

beforeAll(() => {
  getAzureContainerClient.mockResolvedValue({
    getBlockBlobClient: (name) => ({
      download: async () => {
        if (!blobs.has(name)) {
          throw Object.assign(new Error('missing'), { statusCode: 404 });
        }
        return {
          contentLength: blobs.get(name).length,
          readableStreamBody: Readable.from([blobs.get(name)]),
        };
      },
    }),
  });
});

afterEach(() => delete process.env.AZURE_STORAGE_PUBLIC_ACCESS);

const app = express().use('/images', serveBlobImage, (req, res) => res.status(404).end());

it('records a private blob as a path of the head that names it back, and nothing that climbs', () => {
  expect(headPath('images/u1/a b.png')).toBe('/images/u1/a%20b.png');
  expect(blobPathOfHeadPath('/images/u1/a%20b.png?manual=true')).toBe('images/u1/a b.png');
  for (const bad of [
    'https://x.blob.core.windows.net/files/a',
    '//host/a',
    '/images/%2e%2e/x',
    '/images/u1%2Fu2/x',
  ]) {
    expect(blobPathOfHeadPath(bad)).toBeNull();
  }
});

it('serves a picture of the private container, and leaves a public or missing one to the next route', async () => {
  process.env.AZURE_STORAGE_PUBLIC_ACCESS = 'false';
  const served = await request(app).get('/images/u1/a%20b.png');
  expect(served.status).toBe(200);
  expect(served.headers['content-type']).toBe('image/png');
  expect(served.body.toString()).toBe('picture');
  expect((await request(app).get('/images/u1/none.png')).status).toBe(404);
  process.env.AZURE_STORAGE_PUBLIC_ACCESS = 'true';
  expect((await request(app).get('/images/u1/a%20b.png')).status).toBe(404);
});

it('ends the read from the container when the browser drops the request', async () => {
  process.env.AZURE_STORAGE_PUBLIC_ACCESS = 'false';
  const stream = new Readable({ read() {} });
  stream.push('the first bytes');
  getAzureContainerClient.mockResolvedValueOnce({
    getBlockBlobClient: () => ({ download: async () => ({ readableStreamBody: stream }) }),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const closed = new Promise((resolve) => stream.on('close', resolve));
  const request_ = http.get(
    { host: '127.0.0.1', port: server.address().port, path: '/images/u1/big.png' },
    (res) => res.once('data', () => request_.destroy()),
  );
  request_.on('error', () => {});
  await closed;
  expect(stream.destroyed).toBe(true);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

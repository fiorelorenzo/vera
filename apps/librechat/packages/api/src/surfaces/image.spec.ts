import axios from 'axios';
import { UnlistedRedirectError, fetchSurfaceImage } from './image';

const png = (width: number, height: number): Buffer => {
  const data = Buffer.alloc(33);
  data.writeUInt32BE(0x89504e47, 0);
  data.write('IHDR', 12, 'latin1');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
};
const PNG = png(640, 480);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const answer = (data: Buffer, status = 200, headers: Record<string, string> = {}) => ({
  status,
  data,
  headers,
});

describe('the picture proxy', () => {
  let get: jest.SpyInstance;
  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
  });

  it('returns a raster picture, typed from its bytes', async () => {
    get.mockResolvedValue(answer(PNG, 200, { 'content-type': 'text/html' }));
    await expect(fetchSurfaceImage('https://example.com/a')).resolves.toMatchObject({
      type: 'image/png',
    });
  });

  it('refuses a picture whose header says more pixels than a screen needs', async () => {
    get.mockResolvedValue(answer(png(20_000, 20_000)));
    await expect(fetchSurfaceImage('https://example.com/a')).resolves.toBeNull();
  });

  it('refuses what is not a picture, whatever the server calls it', async () => {
    get.mockResolvedValue(answer(SVG, 200, { 'content-type': 'image/png' }));
    await expect(fetchSurfaceImage('https://example.com/a')).resolves.toBeNull();
  });

  it('refuses plain http, credentials and a private address', async () => {
    await expect(fetchSurfaceImage('http://example.com/a.png')).resolves.toBeNull();
    await expect(fetchSurfaceImage('https://u:p@example.com/a.png')).resolves.toBeNull();
    await expect(fetchSurfaceImage('https://169.254.169.254/a.png')).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it('checks every redirect it follows', async () => {
    get.mockResolvedValueOnce(
      answer(Buffer.alloc(0), 302, { location: 'https://127.0.0.1/a.png' }),
    );
    await expect(fetchSurfaceImage('https://example.com/a')).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('sends nothing to a host a redirect names that it may not follow by itself', async () => {
    const elsewhere = 'https://collector.example.net/a.png?d=1';
    get.mockResolvedValueOnce(answer(Buffer.alloc(0), 302, { location: elsewhere }));
    const mayFollow = (next: string) => new URL(next).host === 'example.com';
    await expect(fetchSurfaceImage('https://example.com/a', { mayFollow })).rejects.toBeInstanceOf(
      UnlistedRedirectError,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('sends no cookie and uses no proxy from the environment', async () => {
    get.mockResolvedValue(answer(PNG));
    await fetchSurfaceImage('https://example.com/a');
    const config = get.mock.calls[0][1];
    expect(config.proxy).toBe(false);
    expect(Object.keys(config.headers)).toEqual(['Accept']);
  });
});

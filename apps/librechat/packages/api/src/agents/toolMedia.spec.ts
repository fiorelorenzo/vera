import sharp from 'sharp';
import { randomBytes } from 'crypto';
import { calculateMaxToolResultChars } from '@librechat/agents';
import type { ToolExecuteResult } from '@librechat/agents';
import { compactToolMedia, TOOL_PREVIEW_MAX_CHARS } from './toolMedia';

/** Noise is the worst case for a JPEG: nothing of a real photo compresses this badly. */
async function picture(width: number, height: number, quality: number): Promise<string> {
  const jpeg = await sharp(randomBytes(width * height * 3), {
    raw: { width, height, channels: 3 },
  })
    .jpeg({ quality })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

const block = (url: string) => ({ type: 'image_url', image_url: { url } });

const resultOf = (urls: string[], extra: object = {}): ToolExecuteResult => ({
  toolCallId: 'call',
  status: 'success',
  content: 'ok',
  artifact: { content: urls.map(block), ...extra },
});

const urlsOf = (result: ToolExecuteResult): string[] =>
  (result.artifact as { content: Array<{ image_url: { url: string } }> }).content.map(
    (part) => part.image_url.url,
  );

describe('tool pictures kept as previews', () => {
  it('leaves a picture as large as workspace_view_image returns byte for byte', async () => {
    const viewed = `data:image/webp;base64,${randomBytes(80 * 1024).toString('base64')}`;
    const result = resultOf([viewed]);

    const [kept] = await compactToolMedia([result]);

    expect(kept).toBe(result);
  });

  it('keeps every one of several large pictures of one result, within the budget they share', async () => {
    const large = await picture(800, 600, 95);
    const small = await picture(64, 64, 60);
    const result = resultOf([large, small, large, large, large], {
      imageAttachments: [block(large)],
    });

    const [kept] = await compactToolMedia([result]);

    const urls = urlsOf(kept);
    expect(urls).toHaveLength(5);
    expect(urls[1]).toBe(small);
    expect(urls.join('').length).toBeLessThanOrEqual(TOOL_PREVIEW_MAX_CHARS);
    for (const url of urls) {
      const { format } = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata();
      expect(format).toBe('jpeg');
    }
    expect(kept.artifact).not.toHaveProperty('imageAttachments');
    /** The caller's own artifact, which the attachment callback holds, is untouched. */
    expect(urlsOf(result)[0]).toBe(large);
  }, 60_000);

  /** A 200,000 token window with 64,000 reserved for the answer leaves 136,000 for the run. */
  it('fits every picture within half the cap the SDK gives a smaller window', async () => {
    const limit = calculateMaxToolResultChars(136_000);
    const large = await picture(800, 600, 95);

    const [kept] = await compactToolMedia([resultOf([large, large, large, large])], limit);

    expect(urlsOf(kept)).toHaveLength(4);
    const blocks = (kept.artifact as { content: unknown[] }).content;
    expect(JSON.stringify(blocks).length).toBeLessThanOrEqual(Math.floor(limit / 2));
  }, 60_000);

  it('keeps the first pictures readable and says how many it left out', async () => {
    const large = await picture(800, 600, 95);

    const [kept] = await compactToolMedia([resultOf(Array.from({ length: 30 }, () => large))]);

    const blocks = (kept.artifact as { content: Array<{ type: string; text?: string }> }).content;
    const shown = blocks.filter((part) => part.type === 'image_url');
    expect(shown.length).toBeGreaterThan(1);
    expect(shown.length).toBeLessThan(30);
    expect(blocks[blocks.length - 1].text).toContain(`${30 - shown.length} more pictures`);
  }, 120_000);

  it('shows all of ten large pictures, as smaller previews', async () => {
    const large = await picture(800, 600, 95);

    const [kept] = await compactToolMedia([resultOf(Array.from({ length: 10 }, () => large))]);

    expect(urlsOf(kept)).toHaveLength(10);
    expect(urlsOf(kept).join('').length).toBeLessThanOrEqual(TOOL_PREVIEW_MAX_CHARS);
  }, 120_000);

  it('keeps small pictures as they are beside larger ones', async () => {
    const small = await picture(64, 64, 60);
    const large = await picture(800, 600, 95);

    const [kept] = await compactToolMedia([
      resultOf([...Array.from({ length: 20 }, () => small), large]),
    ]);

    const urls = urlsOf(kept);
    expect(urls).toHaveLength(21);
    expect(urls[0]).toBe(small);
  }, 60_000);
});

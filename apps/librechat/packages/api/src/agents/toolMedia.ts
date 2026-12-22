/**
 * TENANT-ONLY. A picture a tool returns is kept in the run as a small preview (LOR-1609).
 *
 * A tool result's artifact is part of the graph state, so it is saved with every checkpoint: five
 * photos and a floor plan fetched from a mail put 16.6 MB into one subagent step. The full picture
 * is already a file of the conversation (the tool-end callback stores it, and a file a tool hands
 * back by link or inline is stored before its result is read), and a call that needs its bytes
 * reads it from there by `file_id`. What the run keeps, and what the model is shown, is a preview.
 *
 * It runs on the results the host hands to the SDK, after the tool-end callback took its own
 * reference to the full bytes: the artifacts are copied, never mutated.
 */
import sharp from 'sharp';
import { logger } from '@librechat/data-schemas';
import type { ToolExecuteBatchRequest, ToolExecuteResult, EventHandler } from '@librechat/agents';

/**
 * The most characters of data URL the pictures of one tool result keep in the run, all together.
 * The SDK keeps a result's picture blocks within half of its cap for a tool result (400,000
 * characters at most, about 228,000 on a 200,000 token window) and replaces the rest with
 * "omitted oversized atomic tool-content blocks", so several pictures share it. One picture under
 * it, `workspace_view_image`'s output included (80 KB of bytes, about 110,000 characters), passes
 * byte for byte. Six results of one picture stay under 1 MB of saved state.
 */
export const TOOL_PREVIEW_MAX_CHARS: number = 112_000;

/**
 * Longest side and JPEG quality, tried in order until the picture fits. Small text stays readable
 * with resolution more than with quality, so the quality goes down first at 1280 and at 1024.
 */
const PREVIEW_STEPS = [
  [1568, 80],
  [1568, 65],
  [1280, 70],
  [1280, 50],
  [1280, 35],
  [1024, 60],
  [1024, 45],
  [1024, 30],
  [768, 55],
  [768, 40],
  [512, 45],
  [384, 40],
  [256, 40],
] as const;

const DATA_URL = /^data:image\/[\w.+-]+;base64,/;

interface ImageBlock {
  type: 'image_url';
  image_url: { url: string };
}

interface MediaArtifact {
  content?: unknown;
  imageAttachments?: unknown;
}

function isPicture(block: unknown): block is ImageBlock {
  const url = (block as Partial<ImageBlock> | null)?.image_url?.url;
  return typeof url === 'string' && DATA_URL.test(url);
}

async function preview(
  block: ImageBlock,
  maxChars: number,
): Promise<ImageBlock | { type: 'text'; text: string }> {
  const { url } = block.image_url;
  try {
    const original = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    /** Decoded once, at the largest side; the steps encode those pixels. */
    const [largest] = PREVIEW_STEPS[0];
    const { data: pixels, info } = await sharp(original)
      .rotate()
      .resize({ width: largest, height: largest, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { width: info.width, height: info.height, channels: info.channels };
    let data = '';
    for (const [side, quality] of PREVIEW_STEPS) {
      const jpeg = await sharp(pixels, { raw })
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer();
      data = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      if (data.length <= maxChars) {
        break;
      }
    }
    return { ...block, image_url: { ...block.image_url, url: data } };
  } catch (error) {
    logger.warn('[toolMedia] Could not make the preview of a tool picture', error);
    return { type: 'text', text: '(A picture was returned here that could not be previewed.)' };
  }
}

/** The blocks with their pictures brought within the budget they share; every picture stays. */
async function shareBudget(blocks: unknown[], pictures: ImageBlock[]): Promise<unknown[]> {
  const previews = new Map<unknown, unknown>();
  let remaining = TOOL_PREVIEW_MAX_CHARS;
  let left = pictures.length;
  /** Smallest first, so what a small picture does not use goes to the others. One at a time:
   *  each decode holds the whole picture in memory. */
  for (const block of [...pictures].sort(
    (a, b) => a.image_url.url.length - b.image_url.url.length,
  )) {
    const share = Math.floor(remaining / left);
    const kept = block.image_url.url.length <= share ? block : await preview(block, share);
    previews.set(block, kept);
    remaining -= 'image_url' in kept ? kept.image_url.url.length : 0;
    left--;
  }
  return blocks.map((block) => previews.get(block) ?? block);
}

async function compactResult(result: ToolExecuteResult): Promise<ToolExecuteResult> {
  const artifact = result.artifact as MediaArtifact | null | undefined;
  if (artifact == null || typeof artifact !== 'object') {
    return result;
  }
  const content = Array.isArray(artifact.content) ? artifact.content : [];
  const pictures = content.filter(isPicture);
  const chars = pictures.reduce((total, block) => total + block.image_url.url.length, 0);
  const large = chars > TOOL_PREVIEW_MAX_CHARS;
  /** The originals of a resized picture only feed the stored attachment, which has them by now. */
  if (!large && artifact.imageAttachments == null) {
    return result;
  }
  const { imageAttachments: _originals, ...kept } = artifact;
  if (large) {
    kept.content = await shareBudget(content, pictures);
  }
  return { ...result, artifact: kept };
}

/** The results with every large picture of their artifacts replaced by its preview. */
export async function compactToolMedia(results: ToolExecuteResult[]): Promise<ToolExecuteResult[]> {
  const compacted: ToolExecuteResult[] = [];
  for (const result of results) {
    compacted.push(await compactResult(result));
  }
  return compacted;
}

/** The tool-execute handler, its results compacted before they reach the run's state. */
export function keepToolMediaByPreview(handler: EventHandler): EventHandler {
  return {
    handle: (event, data, metadata, graph) => {
      const batch = data as ToolExecuteBatchRequest;
      const request: ToolExecuteBatchRequest = {
        ...batch,
        resolve: (results) => {
          compactToolMedia(results).then(batch.resolve, batch.reject);
        },
      };
      return handler.handle(event, request as typeof data, metadata, graph);
    },
  };
}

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
 * The SDK keeps a result's picture blocks within half of the agent's cap for a tool result (a share
 * of its context window, 400,000 characters at most) and replaces the rest with "omitted oversized
 * atomic tool-content blocks", so a smaller window takes a smaller budget (LOR-1660). One picture under
 * it, `workspace_view_image`'s output included (80 KB of bytes, about 110,000 characters), passes
 * byte for byte. Six results of one picture stay under 1 MB of saved state.
 */
export const TOOL_PREVIEW_MAX_CHARS: number = 112_000;

/** The room of a picture block beside its data URL, as the SDK counts it. */
const BLOCK_CHARS = 200;

/** A picture this small is never made smaller or counted against how many larger ones fit: it costs its own size. */
const SMALL_CHARS = 16_000;

/** The smallest share a larger picture is previewed into; with more of them than fit at it, the later ones are left out and said. */
const PREVIEW_MIN_CHARS = 8_000;

/** What the pictures of one result may take for an agent whose cap for a tool result is `limit` characters. */
export const pictureBudget = (limit: number | undefined): number =>
  limit == null ? TOOL_PREVIEW_MAX_CHARS : Math.min(TOOL_PREVIEW_MAX_CHARS, Math.floor(limit / 2));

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
  [192, 35],
  [128, 35],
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

/** The pictures the result keeps within `budget`, in the order it has them, and what is left for the larger ones' previews. */
function fitting(all: ImageBlock[], budget: number): { large: ImageBlock[]; small: ImageBlock[] } {
  let remaining = budget;
  const small = all.filter((block) => {
    const cost = block.image_url.url.length + BLOCK_CHARS;
    if (block.image_url.url.length > SMALL_CHARS || cost > remaining) {
      return false;
    }
    remaining -= cost;
    return true;
  });
  const larger = all.filter((block) => block.image_url.url.length > SMALL_CHARS);
  const fit = Math.floor(remaining / (PREVIEW_MIN_CHARS + BLOCK_CHARS));
  /** A result never shows nothing. */
  return { small, large: larger.slice(0, Math.max(small.length > 0 ? 0 : 1, fit)) };
}

/**
 * The blocks with their pictures brought within the budget they share. Every picture stays while the larger ones can each
 * be previewed; past that the first ones do, and one line says how many are missing.
 */
async function shareBudget(
  blocks: unknown[],
  all: ImageBlock[],
  budget: number,
): Promise<unknown[]> {
  const previews = new Map<unknown, unknown>();
  const { small, large } = fitting(all, budget);
  const shownPictures = new Set<ImageBlock>([...small, ...large]);
  const omitted = new Set<unknown>(all.filter((block) => !shownPictures.has(block)));
  let remaining =
    budget -
    shownPictures.size * BLOCK_CHARS -
    small.reduce((total, block) => total + block.image_url.url.length, 0);
  let left = large.length;
  /** Smallest first, so what a small picture does not use goes to the others. One at a time:
   *  each decode holds the whole picture in memory. */
  for (const block of [...large].sort((a, b) => a.image_url.url.length - b.image_url.url.length)) {
    const share = Math.floor(remaining / left);
    const kept = block.image_url.url.length <= share ? block : await preview(block, share);
    previews.set(block, kept);
    remaining -= 'image_url' in kept ? kept.image_url.url.length : 0;
    left--;
  }
  const shown = blocks
    .filter((block) => !omitted.has(block))
    .map((block) => previews.get(block) ?? block);
  if (omitted.size > 0) {
    shown.push({
      type: 'text',
      text: `(${omitted.size} more pictures of this result are not shown: only ${all.length - omitted.size} fit what this model can take. Ask for the others a few at a time.)`,
    });
  }
  return shown;
}

async function compactResult(
  result: ToolExecuteResult,
  budget: number,
): Promise<ToolExecuteResult> {
  const artifact = result.artifact as MediaArtifact | null | undefined;
  if (artifact == null || typeof artifact !== 'object') {
    return result;
  }
  const content = Array.isArray(artifact.content) ? artifact.content : [];
  const pictures = content.filter(isPicture);
  const chars = pictures.reduce((total, block) => total + block.image_url.url.length, 0);
  const large = chars + pictures.length * BLOCK_CHARS > budget;
  /** The originals of a resized picture only feed the stored attachment, which has them by now. */
  if (!large && artifact.imageAttachments == null) {
    return result;
  }
  const { imageAttachments: _originals, ...kept } = artifact;
  if (large) {
    kept.content = await shareBudget(content, pictures, budget);
  }
  return { ...result, artifact: kept };
}

/** The results with every large picture of their artifacts replaced by its preview. */
export async function compactToolMedia(
  results: ToolExecuteResult[],
  limit?: number,
): Promise<ToolExecuteResult[]> {
  const budget = pictureBudget(limit);
  const compacted: ToolExecuteResult[] = [];
  for (const result of results) {
    compacted.push(await compactResult(result, budget));
  }
  return compacted;
}

/**
 * The tool-execute handler, its results compacted before they reach the run's state. `limitOf` answers the calling agent's
 * cap for a tool result, in characters.
 */
export function keepToolMediaByPreview(
  handler: EventHandler,
  limitOf?: (agentId: string | undefined) => number | undefined,
): EventHandler {
  return {
    handle: (event, data, metadata, graph) => {
      const batch = data as ToolExecuteBatchRequest;
      const request: ToolExecuteBatchRequest = {
        ...batch,
        resolve: (results) => {
          compactToolMedia(results, limitOf?.(batch.agentId)).then(batch.resolve, batch.reject);
        },
      };
      return handler.handle(event, request as typeof data, metadata, graph);
    },
  };
}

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
 * The most base64 characters one picture keeps in the run. The SDK counts a picture's characters
 * against its cap for a tool result (400,000 at most) and drops one that does not fit, so six
 * previews fit one result, and six fetched files stay under 1 MB of saved state.
 */
export const TOOL_PREVIEW_MAX_CHARS: number = 64 * 1024;

/** Longest side and JPEG quality, tried in order until the picture fits: detail is kept first. */
const PREVIEW_STEPS = [
  [1568, 80],
  [1280, 70],
  [1280, 50],
  [1024, 55],
  [768, 60],
  [768, 45],
  [512, 45],
  [384, 40],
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

function isLargeImage(block: unknown): block is ImageBlock {
  const url = (block as Partial<ImageBlock> | null)?.image_url?.url;
  return typeof url === 'string' && url.length > TOOL_PREVIEW_MAX_CHARS && DATA_URL.test(url);
}

async function preview(block: ImageBlock): Promise<ImageBlock | { type: 'text'; text: string }> {
  const { url } = block.image_url;
  try {
    const original = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    let data = '';
    for (const [side, quality] of PREVIEW_STEPS) {
      const jpeg = await sharp(original)
        .rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality })
        .toBuffer();
      data = jpeg.toString('base64');
      if (data.length <= TOOL_PREVIEW_MAX_CHARS) {
        break;
      }
    }
    return { ...block, image_url: { ...block.image_url, url: `data:image/jpeg;base64,${data}` } };
  } catch (error) {
    logger.warn('[toolMedia] Could not make the preview of a tool picture', error);
    return { type: 'text', text: '(A picture was returned here that could not be previewed.)' };
  }
}

async function compactResult(result: ToolExecuteResult): Promise<ToolExecuteResult> {
  const artifact = result.artifact as MediaArtifact | null | undefined;
  if (artifact == null || typeof artifact !== 'object') {
    return result;
  }
  const content = Array.isArray(artifact.content) ? artifact.content : undefined;
  const large = content?.some(isLargeImage) === true;
  /** The originals of a resized picture only feed the stored attachment, which has them by now. */
  if (!large && artifact.imageAttachments == null) {
    return result;
  }
  const { imageAttachments: _originals, ...kept } = artifact;
  if (large) {
    const blocks: unknown[] = [];
    /** One at a time: each decode holds the whole picture in memory. */
    for (const block of content as unknown[]) {
      blocks.push(isLargeImage(block) ? await preview(block) : block);
    }
    kept.content = blocks;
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

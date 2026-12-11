import path from 'node:path';
import { logger } from '@librechat/data-schemas';
import { HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';

/**
 * Keeps the images an MCP tool returned during the current run in the model's view.
 *
 * The SDK's Anthropic projection (`projectAnthropicArtifactContent`, called by the Graph before
 * each model request whose last message is a ToolMessage) folds a tool's artifact content (the
 * image of a screenshot) into the ToolMessage only for the batch that answers the LATEST AI
 * message. One step later that batch is no longer the latest, the ToolMessage shows just its
 * text ("Took a screenshot...") and the model has lost the page it was looking at.
 *
 * This wraps the SDK's own function: for each earlier batch of the current run (the tool
 * messages after the last HumanMessage) that carried an image, it calls the ORIGINAL function
 * on the messages up to that batch, so what is projected, how it is bounded and how its
 * provenance is stamped stay the SDK's, and splices the projected tool messages back. The
 * artifact stays on the stored message, so the attachment callback keeps reading it.
 */

/**
 * How many tool batches that carried an image stay projected, the latest one included.
 * A screenshot is a few thousand tokens at most, so six keep several steps of a page in view
 * without letting a long browsing run grow the request without end (the SDK drops the whole
 * artifact projection, the latest one too, when it does not fit the context budget, so the
 * bound also keeps that from happening early). Images of earlier turns are not touched.
 */
export const RUN_IMAGE_BATCH_LIMIT = 6;

type ProjectArtifacts = (messages: BaseMessage[], maxChars?: number) => BaseMessage[];

const WRAPPED = Symbol.for('assistant.runImages.wrapped');
const CORE_MODULE = path.join('messages', 'core.cjs');

function isImageBlock(block: unknown): boolean {
  return (
    typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    (block.type === 'image_url' || block.type === 'image')
  );
}

function hasImage(message: BaseMessage): boolean {
  if (!(message instanceof ToolMessage)) {
    return false;
  }
  const content: unknown = message.artifact?.content;
  return Array.isArray(content) && content.some(isImageBlock);
}

/** First index of the run of consecutive ToolMessages that ends at `end`. */
function batchStart(messages: BaseMessage[], end: number): number {
  let start = end;
  while (start > 0 && messages[start - 1] instanceof ToolMessage) {
    start--;
  }
  return start;
}

function batchHasImage(messages: BaseMessage[], start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    if (hasImage(messages[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps the SDK projection so every image-carrying tool batch of the current run stays
 * projected, up to {@link RUN_IMAGE_BATCH_LIMIT} batches.
 */
export function keepRunImages(project: ProjectArtifacts): ProjectArtifacts {
  const wrapped: ProjectArtifacts = (messages, maxChars) => {
    let result = project(messages, maxChars);
    const lastIndex = messages.length - 1;
    if (!(messages[lastIndex] instanceof ToolMessage)) {
      return result;
    }

    const latestStart = batchStart(messages, lastIndex);
    const latestHasImage = batchHasImage(messages, latestStart, lastIndex);
    let remaining = RUN_IMAGE_BATCH_LIMIT - (latestHasImage ? 1 : 0);
    let index = latestStart - 1;
    while (remaining > 0 && index >= 0 && !(messages[index] instanceof HumanMessage)) {
      if (!(messages[index] instanceof ToolMessage)) {
        index--;
        continue;
      }
      const end = index;
      const start = batchStart(messages, end);
      index = start - 1;
      if (!batchHasImage(messages, start, end)) {
        continue;
      }
      remaining--;
      const projected = project(messages.slice(0, end + 1), maxChars);
      for (let i = start; i <= end; i++) {
        if (projected[i] === messages[i] || result[i] === projected[i]) {
          continue;
        }
        if (result === messages) {
          result = [...messages];
        }
        result[i] = projected[i];
      }
    }
    return result;
  };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  return wrapped;
}

/** Set once the install has failed, so a process logs that once rather than on every run. */
let installFailed = false;

/**
 * Replaces `projectAnthropicArtifactContent` on the SDK's CJS `messages/core.cjs` exports
 * object, which the Graph reads on every call, with {@link keepRunImages} of the original.
 * Idempotent. When the SDK no longer exposes a writable function there (an upgrade moved
 * it), it logs once and leaves the SDK alone: the model then sees an image for one step only.
 */
export function installRunImageRetention(): boolean {
  if (installFailed) {
    return false;
  }
  try {
    const agentsMain = require.resolve('@librechat/agents');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require(path.join(path.dirname(agentsMain), CORE_MODULE)) as Record<
      string,
      unknown
    >;
    const descriptor = Object.getOwnPropertyDescriptor(core, 'projectAnthropicArtifactContent');
    if (typeof descriptor?.value !== 'function' || descriptor.writable !== true) {
      installFailed = true;
      logger.warn(
        '[runImages] The agents SDK no longer exposes a writable projectAnthropicArtifactContent; ' +
          'a tool image will reach the model for one step only',
      );
      return false;
    }
    const current = descriptor.value as ProjectArtifacts & { [WRAPPED]?: true };
    if (current[WRAPPED] === true) {
      return true;
    }
    core.projectAnthropicArtifactContent = keepRunImages(current);
    return true;
  } catch (error) {
    installFailed = true;
    logger.warn('[runImages] Could not keep tool images in view for the whole run', error);
    return false;
  }
}

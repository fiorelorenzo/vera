/**
 * TENANT-ONLY. `generate_picture`: the head's own tool of a voice with `pictures: true`. The picture goes back as an artifact of the
 * call, which the head saves as the person's own file and shows under the answer (`toolEndCallback`, `saveBase64Image`).
 */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { ContentTypes, isOutsiderRole } from 'librechat-data-provider';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { IUser } from '@librechat/data-schemas';
import type { Picture, PictureDeps } from './generate';
import type { PictureRoute } from './routes';
import { PICTURE_QUALITIES, PICTURE_SHAPES, PictureError, generatePicture } from './generate';
import { pictureRoutesFrom } from './routes';
import { OWN_KEY_NEEDED_CODE, OWN_KEY_REFUSALS, ownKeyFor } from '../../utils/ownKey';

export const PICTURE_TOOL_NAME = 'generate_picture';

/** How the chat tells a failed call from a picture (`isError`, `@librechat/chat`). */
const failed = (why: string): [string, Record<string, never>] => [
  `Error processing tool: ${why}`,
  {},
];

const PROMPT_MAX = 4000;

const DESCRIPTION =
  'Make a new picture from a description and show it to the person under your answer. ' +
  'The description is sent to the picture provider. For charts of data, run code instead.';

const PROMPT_WORDS = 'What the picture shows: subject, style, composition, any words in it.';

const pictureSchema: z.ZodObject<{
  prompt: z.ZodString;
  shape: z.ZodOptional<
    z.ZodEnum<{ square: 'square'; landscape: 'landscape'; portrait: 'portrait' }>
  >;
  quality: z.ZodOptional<z.ZodEnum<{ low: 'low'; medium: 'medium'; high: 'high' }>>;
}> = z.object({
  prompt: z.string().min(1).max(PROMPT_MAX).describe(PROMPT_WORDS),
  shape: z.enum(PICTURE_SHAPES).optional().describe('Default square.'),
  quality: z.enum(PICTURE_QUALITIES).optional().describe('Default medium.'),
});

/** The definition the event-driven loader reads, without building the tool. */
export const PictureToolDefinition: {
  name: string;
  description: string;
  schema: {
    type: 'object';
    properties: {
      prompt: { type: 'string'; maxLength: number; description: string };
      shape: { type: 'string'; enum: string[]; description: string };
      quality: { type: 'string'; enum: string[]; description: string };
    };
    required: string[];
  };
  responseFormat: 'content_and_artifact';
} = {
  name: PICTURE_TOOL_NAME,
  description: DESCRIPTION,
  schema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', maxLength: PROMPT_MAX, description: PROMPT_WORDS },
      shape: { type: 'string', enum: [...PICTURE_SHAPES], description: 'Default square.' },
      quality: { type: 'string', enum: [...PICTURE_QUALITIES], description: 'Default medium.' },
    },
    required: ['prompt'],
  },
  responseFormat: 'content_and_artifact',
};

export interface PictureToolOptions {
  user?: Partial<IUser> | null;
  routes?: readonly PictureRoute[];
  deps?: PictureDeps;
  maySpend?: PictureDeps['maySpend'];
  /** Called once a picture was made, with what it was asked with. */
  onPicture?: (picture: Picture) => Promise<void>;
}

export function createPictureTool({
  user,
  routes,
  deps,
  maySpend,
  onPicture,
}: PictureToolOptions): DynamicStructuredTool<typeof pictureSchema> {
  return tool(
    async (input: z.infer<typeof pictureSchema>, config?: { signal?: AbortSignal }) => {
      const uid = String(user?.id ?? user?._id ?? '');
      const email = String(user?.email ?? '').trim();
      /** Every route is on the installation's key: a person account is refused, typed (`utils/ownKey.ts`). */
      try {
        await ownKeyFor({ user, endpoint: PICTURE_TOOL_NAME, keyless: true });
      } catch {
        return failed(OWN_KEY_REFUSALS[OWN_KEY_NEEDED_CODE]);
      }
      /** A guest has no signed identity and no plan, and the installation's keys are not theirs to spend. */
      if (uid === '' || email === '' || isOutsiderRole(user?.role)) {
        return failed('Pictures are not available to this person.');
      }
      let picture: Picture;
      try {
        picture = await generatePicture({
          routes: routes ?? pictureRoutesFrom(),
          request: {
            prompt: input.prompt,
            shape: input.shape ?? 'square',
            quality: input.quality ?? 'medium',
          },
          person: { uid, email },
          signal: config?.signal,
          deps: { ...deps, maySpend: maySpend ?? deps?.maySpend },
        });
      } catch (error) {
        if (error instanceof PictureError) {
          return failed(error.message);
        }
        throw error;
      }
      await onPicture?.(picture).catch((error: unknown) => {
        logger.error('[pictures] could not record a picture:', error);
      });
      return [
        [
          {
            type: ContentTypes.TEXT,
            text: `The picture was made with ${picture.route.model} through ${picture.route.label} and is shown to the person under your answer. Do not link or repeat it.`,
          },
        ],
        {
          content: [
            {
              type: ContentTypes.IMAGE_URL,
              image_url: { url: `data:${picture.mimeType};base64,${picture.data}` },
            },
          ],
          file_ids: [randomUUID()],
        },
      ];
    },
    {
      name: PICTURE_TOOL_NAME,
      description: DESCRIPTION,
      schema: pictureSchema,
      responseFormat: 'content_and_artifact',
    },
  );
}

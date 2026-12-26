/**
 * TENANT-ONLY. One ledger row per picture, so the person's usage and the budget guard see it (`docs/develop/usage.md`). A picture is counted as
 * one output unit whose price is the route's, in credits (a US dollar is 1,000,000): the row is priced by that and by no token table.
 * A plan's picture is recorded as `subscription`: what it would have cost, not billed.
 */
import type { TCustomConfig, TTransactionsConfig } from 'librechat-data-provider';
import type { Picture } from './generate';

/** The `context` of a picture's row. */
export const PICTURE_CONTEXT = 'picture';

const CREDITS_PER_USD = 1e6;
/** A wide or tall OpenAI picture: 1536x1024 against 1024x1024. */
const LARGER_SHAPE = 1.5;

export interface PictureSpendContext {
  userId: string;
  conversationId?: string;
  messageId?: string;
  agentId?: string | null;
  projectId?: string | null;
  balance?: Partial<TCustomConfig['balance']> | null;
  transactions?: Partial<TTransactionsConfig>;
}

export interface PictureTransaction extends Omit<PictureSpendContext, 'userId' | 'balance'> {
  user: string;
  balance?: Partial<TCustomConfig['balance']>;
  model: string;
  context: typeof PICTURE_CONTEXT;
  valueKey: string;
  tokenType: 'completion';
  rawAmount: number;
  providerId: string;
  providerKind: string;
  endpointTokenConfig: Record<string, Record<string, number>>;
}

export function pictureUsd({
  route,
  quality,
  size,
}: Pick<Picture, 'route' | 'quality' | 'size'>): number {
  const usd = route.price?.usd[quality] ?? 0;
  const [width, height] = size.split('x');
  return height != null && width !== height ? usd * LARGER_SHAPE : usd;
}

export function pictureTransaction(
  picture: Picture,
  context: PictureSpendContext,
): PictureTransaction {
  const { route, size, quality } = picture;
  const { userId, balance, ...rest } = context;
  return {
    ...rest,
    ...(balance != null && { balance }),
    user: userId,
    model: route.model,
    context: PICTURE_CONTEXT,
    valueKey: `${PICTURE_CONTEXT}:${size}:${quality}`,
    tokenType: 'completion',
    rawAmount: -1,
    providerId: route.providerId,
    providerKind: route.kind,
    endpointTokenConfig: {
      [route.model]: { prompt: 0, completion: Math.round(pictureUsd(picture) * CREDITS_PER_USD) },
    },
  };
}

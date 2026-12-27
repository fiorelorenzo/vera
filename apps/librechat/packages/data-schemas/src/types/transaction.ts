export interface TransactionData {
  user: string;
  conversationId: string;
  tokenType: string;
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
  messageId?: string;
  agentId?: string | null;
  projectId?: string | null;
  providerId?: string | null;
  providerKind?: string | null;
  runId?: string | null;
  /** TENANT-ONLY: the person's own API key paid. */
  ownKey?: boolean;
  inputTokenCount?: number;
  rateDetail?: Record<string, number>;
}

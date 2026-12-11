import path from 'node:path';
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { Run, Providers } from '@librechat/agents';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { RUN_IMAGE_BATCH_LIMIT, installRunImageRetention } from './runImages';

type Project = (messages: BaseMessage[], maxChars?: number) => BaseMessage[];

/** The exports object the SDK's Graph reads `projectAnthropicArtifactContent` from, on every call. */
function sdkCore(): { projectAnthropicArtifactContent: Project } {
  const main = require.resolve('@librechat/agents');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(path.dirname(main), 'messages', 'core.cjs'));
}

interface ImageBlock {
  type: 'image_url';
  image_url: { url: string };
}

const image = (id: string): ImageBlock => ({
  type: 'image_url',
  image_url: { url: `data:image/png;base64,${id}` },
});

const call = (id: string) =>
  new AIMessage({ content: '', tool_calls: [{ id, name: 'take_screenshot', args: {} }] });

const shot = (id: string) =>
  new ToolMessage({
    content: 'Took a screenshot',
    tool_call_id: id,
    artifact: { content: [image(id)] },
  });

const text = (id: string) => new ToolMessage({ content: 'Clicked', tool_call_id: id });

const isImage = (block: unknown, id: string): boolean =>
  typeof block === 'object' &&
  block !== null &&
  'image_url' in block &&
  JSON.stringify(block.image_url).includes(id);

const hasImage = (message: BaseMessage, id: string) =>
  Array.isArray(message.content) && message.content.some((block) => isImage(block, id));

describe('keeping a tool image in view for the rest of the run', () => {
  beforeAll(() => {
    installRunImageRetention();
  });

  it('installs into the SDK', () => {
    expect(installRunImageRetention()).toBe(true);
  });

  it('is what the SDK module the Graph reads exports once installed, and installs once', () => {
    const installed = sdkCore().projectAnthropicArtifactContent;
    expect(
      (installed as unknown as Record<symbol, unknown>)[Symbol.for('assistant.runImages.wrapped')],
    ).toBe(true);
    expect(installRunImageRetention()).toBe(true);
    expect(sdkCore().projectAnthropicArtifactContent).toBe(installed);
  });

  it('keeps the image of an earlier batch on the next step and leaves a text-only batch alone', () => {
    const messages: BaseMessage[] = [
      new HumanMessage('open the page'),
      call('a'),
      shot('a'),
      call('b'),
      text('b'),
    ];

    const projected = sdkCore().projectAnthropicArtifactContent(messages);

    expect(hasImage(projected[2], 'a')).toBe(true);
    expect(projected[4]).toBe(messages[4]);
    expect(projected[1]).toBe(messages[1]);
    // The stored message keeps its artifact: the attachment callback reads it for the UI.
    expect((messages[2] as ToolMessage).artifact.content).toHaveLength(1);
    expect(messages[2].content).toBe('Took a screenshot');
  });

  it('still projects the batch that answers the latest message, as the SDK does', () => {
    const messages: BaseMessage[] = [
      new HumanMessage('go'),
      call('a'),
      shot('a'),
      call('b'),
      shot('b'),
    ];

    const projected = sdkCore().projectAnthropicArtifactContent(messages);

    expect(hasImage(projected[2], 'a')).toBe(true);
    expect(hasImage(projected[4], 'b')).toBe(true);
  });

  it('keeps only the last image-carrying batches of a long run', () => {
    const messages: BaseMessage[] = [new HumanMessage('browse')];
    const total = RUN_IMAGE_BATCH_LIMIT + 3;
    for (let i = 0; i < total; i++) {
      messages.push(call(`s${i}`), shot(`s${i}`));
      // A text-only batch between screenshots does not use up the bound.
      messages.push(call(`t${i}`), text(`t${i}`));
    }

    const projected = sdkCore().projectAnthropicArtifactContent(messages);

    const kept = [];
    for (let i = 0; i < total; i++) {
      if (hasImage(projected[1 + i * 4 + 1], `s${i}`)) {
        kept.push(i);
      }
    }
    expect(kept).toEqual(
      Array.from({ length: RUN_IMAGE_BATCH_LIMIT }, (_, k) => total - RUN_IMAGE_BATCH_LIMIT + k),
    );
  });

  it('counts the latest batch against the bound', () => {
    const messages: BaseMessage[] = [new HumanMessage('browse')];
    const total = RUN_IMAGE_BATCH_LIMIT + 2;
    for (let i = 0; i < total; i++) {
      messages.push(call(`s${i}`), shot(`s${i}`));
    }

    const projected = sdkCore().projectAnthropicArtifactContent(messages);

    const kept = [];
    for (let i = 0; i < total; i++) {
      if (hasImage(projected[2 + i * 2], `s${i}`)) {
        kept.push(i);
      }
    }
    expect(kept).toEqual(
      Array.from({ length: RUN_IMAGE_BATCH_LIMIT }, (_, k) => total - RUN_IMAGE_BATCH_LIMIT + k),
    );
  });

  it('does not reach back into an earlier turn', () => {
    const messages: BaseMessage[] = [
      new HumanMessage('first question'),
      call('old'),
      shot('old'),
      new AIMessage('answer'),
      new HumanMessage('second question'),
      call('a'),
      text('a'),
    ];

    const projected = sdkCore().projectAnthropicArtifactContent(messages);

    expect(projected[2]).toBe(messages[2]);
    expect(projected).toBe(messages);
  });

  it('returns the messages untouched when the last one is not a tool result', () => {
    const messages: BaseMessage[] = [
      new HumanMessage('go'),
      call('a'),
      shot('a'),
      new AIMessage('done'),
    ];

    expect(sdkCore().projectAnthropicArtifactContent(messages)).toBe(messages);
  });
});

describe('the SDK graph with the override installed', () => {
  it('sends a tool image to the model on every later step of the run', async () => {
    expect(installRunImageRetention()).toBe(true);
    const run = await Run.create({
      runId: 'run-images',
      skipCleanup: true,
      tokenCounter: () => 1,
      graphConfig: {
        type: 'standard',
        maxContextTokens: 100_000,
        llmConfig: { provider: Providers.ANTHROPIC, apiKey: 'unused', streaming: false },
        tools: [
          tool(async () => ['Took a screenshot', { content: [image('page')] }], {
            name: 'take_screenshot',
            description: 'Screenshot',
            schema: z.object({}),
            responseFormat: 'content_and_artifact',
          }),
          tool(async () => 'Clicked', {
            name: 'click',
            description: 'Click',
            schema: z.object({}),
          }),
        ],
      },
    });
    if (run.Graph == null) throw new Error('Missing graph');
    const requests: BaseMessage[][] = [];
    const script = ['take_screenshot', 'click', 'click'];
    run.Graph.overrideModel = {
      invoke: async (messages: BaseMessage[]): Promise<AIMessageChunk> => {
        requests.push(messages);
        const name = script[requests.length - 1];
        return name == null
          ? new AIMessageChunk('done')
          : new AIMessageChunk({
              content: '',
              tool_calls: [{ id: `call_${requests.length}`, name, args: {} }],
            });
      },
    };

    await run.processStream(
      { messages: [new HumanMessage('look at the page')] },
      { configurable: { thread_id: 'run-images' }, version: 'v2' },
    );

    expect(requests).toHaveLength(4);
    const screenshotOf = (request: BaseMessage[]) =>
      request.find((m) => m instanceof ToolMessage && m.tool_call_id === 'call_1');
    expect(hasImage(screenshotOf(requests[1])!, 'page')).toBe(true);
    expect(hasImage(screenshotOf(requests[2])!, 'page')).toBe(true);
    expect(hasImage(screenshotOf(requests[3])!, 'page')).toBe(true);
  });
});

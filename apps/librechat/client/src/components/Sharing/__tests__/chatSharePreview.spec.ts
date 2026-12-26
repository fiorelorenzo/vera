import { ContentTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { previewChatShare } from '../chatSharePreview';

const message = (over: Record<string, unknown>) => over as unknown as TMessage;

describe('previewChatShare', () => {
  it('counts what the copy will show: the questions and answers, the tool results with their output, the attached files', () => {
    const preview = previewChatShare([
      message({ isCreatedByUser: true, text: 'Summarise the sheet', files: [{}, {}] }),
      message({
        isCreatedByUser: false,
        text: '',
        content: [
          { type: ContentTypes.TOOL_CALL, tool_call: { name: 'read_sheet', output: 'a,b' } },
          { type: ContentTypes.TOOL_CALL, tool_call: { name: 'read_sheet', output: 'c,d' } },
          { type: ContentTypes.TOOL_CALL, tool_call: { name: 'send_mail' } },
          { type: ContentTypes.TEXT, text: 'Here it is.' },
        ],
      }),
    ]);

    expect(preview.messages).toBe(2);
    expect(preview.toolResults).toBe(2);
    expect(preview.tools).toEqual(['read_sheet', 'send_mail']);
    expect(preview.files).toBe(2);
    expect(preview.lines).toEqual([
      { mine: true, text: 'Summarise the sheet' },
      { mine: false, text: 'Here it is.' },
    ]);
  });

  it('shows the last few messages, shortened to one line each, oldest first', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      message({ isCreatedByUser: i % 2 === 0, text: `line ${i}\n${'x'.repeat(300)}` }),
    );
    const preview = previewChatShare(many);

    expect(preview.messages).toBe(7);
    expect(preview.lines.map((line) => line.text.slice(0, 6))).toEqual([
      'line 3',
      'line 4',
      'line 5',
      'line 6',
    ]);
    for (const line of preview.lines) {
      expect(line.text.length).toBeLessThanOrEqual(140);
      expect(line.text).not.toContain('\n');
    }
  });

  it('says the chat read project code, and counts no output of those calls', () => {
    const read = { name: 'repo_read_mcp_code-reader', output: 'code' };
    const preview = previewChatShare([
      message({
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              name: 'subagent',
              output: 'done',
              subagent_content: [{ type: ContentTypes.TOOL_CALL, tool_call: read }],
            },
          },
        ],
      }),
    ]);
    expect(preview).toMatchObject({ code: true, toolResults: 1, tools: ['subagent'] });
    expect(
      previewChatShare([message({ content: [{ type: ContentTypes.TOOL_CALL, tool_call: read }] })]),
    ).toMatchObject({ code: true, toolResults: 0, tools: [] });
  });

  it('counts nothing for a chat with no words yet', () => {
    expect(previewChatShare([])).toEqual({
      messages: 0,
      toolResults: 0,
      tools: [],
      code: false,
      files: 0,
      lines: [],
    });
    expect(previewChatShare([message({ text: '  ' })]).messages).toBe(0);
  });
});

const { unansweredDefinitions, answerUnanswered } = require('./unansweredMcp');

describe('a connector that does not answer in a scheduled run', () => {
  const selected = [
    'search_mcp_mail',
    'send_mcp_mail',
    'search_mcp_docs',
    'sys__all__sys_mcp_mail',
    'web_search',
  ];

  it('lists its selected tools, which say so, and answers a call without connecting', async () => {
    const req = {};
    const definitions = unansweredDefinitions(req, 'mail', 'Company Mail', selected);
    expect(Object.keys(definitions)).toEqual([
      'search_mcp_mail',
      'send_mcp_mail',
      'unavailable_mcp_mail',
    ]);
    const sentence = 'Company Mail does not answer now: this tool cannot be used in this run.';
    expect(definitions.search_mcp_mail.function.description).toBe(sentence);

    const { tools, rest } = answerUnanswered(req, ['send_mcp_mail', 'search_mcp_docs']);
    expect(rest).toEqual(['search_mcp_docs']);
    expect(tools.map((each) => each.name)).toEqual(['send_mcp_mail']);
    await expect(tools[0].invoke({})).resolves.toBe(sentence);
  });

  it('leaves every name to be loaded where nothing is unanswered', () => {
    expect(answerUnanswered({}, ['search_mcp_mail'])).toEqual({
      tools: [],
      rest: ['search_mcp_mail'],
    });
  });
});

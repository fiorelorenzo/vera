import { refusesStreamUsage, streamUsageFetch } from './streamUsage';

const request = {
  method: 'POST',
  body: JSON.stringify({ model: 'm', stream: true, stream_options: { include_usage: true } }),
};
const sent = (base: jest.Mock) => base.mock.calls.map(([, init]) => JSON.parse(init.body));

describe('streamUsageFetch', () => {
  it('sends a refused turn once more without stream_options, and no longer asks that endpoint', async () => {
    const base = jest.fn(async (_input, init) =>
      init.body.includes('stream_options')
        ? new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 })
        : new Response('ok'),
    );
    const send = streamUsageFetch('old-server', base);

    expect((await send('http://llm.test', request)).status).toBe(200);
    expect((await send('http://llm.test', request)).status).toBe(200);

    expect(sent(base).map((body) => 'stream_options' in body)).toEqual([true, false, false]);
    expect(refusesStreamUsage('old-server')).toBe(true);
    expect(refusesStreamUsage('another')).toBe(false);
  });

  it('passes on a 400 about something else, with its words', async () => {
    const base = jest.fn(async () => new Response('the model is unknown', { status: 400 }));

    const response = await streamUsageFetch('fine', base)('http://llm.test', request);

    expect(await response.text()).toBe('the model is unknown');
    expect(base).toHaveBeenCalledTimes(1);
    expect(refusesStreamUsage('fine')).toBe(false);
  });
});

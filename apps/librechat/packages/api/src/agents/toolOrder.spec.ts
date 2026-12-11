import { mapOrderedByKey } from './toolOrder';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Item = { id: string; key?: string; ms: number; fail?: boolean };

describe('mapOrderedByKey', () => {
  const run = (items: Item[]) => {
    const started: string[] = [];
    const finished: string[] = [];
    const result = mapOrderedByKey(
      items,
      async (item) => {
        started.push(item.id);
        await sleep(item.ms);
        finished.push(item.id);
        if (item.fail) {
          throw new Error(item.id);
        }
        return item.id;
      },
      (item) => item.key,
    );
    return { started, finished, result };
  };

  it('keeps written order per key even when the first call is slower', async () => {
    const { started, finished, result } = run([
      { id: 'a', key: 'k', ms: 40 },
      { id: 'b', key: 'k', ms: 1 },
      { id: 'c', key: 'k', ms: 1 },
    ]);
    expect(await result).toEqual(['a', 'b', 'c']);
    expect(started).toEqual(['a', 'b', 'c']);
    expect(finished).toEqual(['a', 'b', 'c']);
  });

  it('runs distinct keys and unkeyed items concurrently', async () => {
    const { started, finished, result } = run([
      { id: 'a', key: 'x', ms: 30 },
      { id: 'b', key: 'y', ms: 1 },
      { id: 'c', ms: 1 },
    ]);
    await sleep(5);
    expect(started).toEqual(['a', 'b', 'c']);
    expect(await result).toEqual(['a', 'b', 'c']);
    expect(finished).toEqual(['b', 'c', 'a']);
  });

  it('runs the next call of a key after a failed one, then rejects', async () => {
    const { started, result } = run([
      { id: 'a', key: 'k', ms: 1, fail: true },
      { id: 'b', key: 'k', ms: 1 },
    ]);
    await expect(result).rejects.toThrow('a');
    await sleep(20);
    expect(started).toEqual(['a', 'b']);
  });
});

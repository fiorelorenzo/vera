import { createPictureSiteHandlers, MAX_PICTURE_SITES } from './sites';

function fakeStore(initial: string[] = []) {
  const held = new Set(initial);
  const user = () => ({ personalization: { pictureSites: [...held] } }) as never;
  return {
    getUserById: jest.fn(async () => user()),
    addUserPictureSite: jest.fn(async (_id: string, site: string) => {
      held.add(site);
      return user();
    }),
    removeUserPictureSite: jest.fn(async (_id: string, site: string) => {
      held.delete(site);
      return user();
    }),
  };
}

function call(
  handler: (req: never, res: never) => Promise<unknown>,
  req: { body?: unknown; params?: { site?: string } },
) {
  const res = {
    code: 200,
    body: undefined as unknown,
    status(code: number) {
      res.code = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return handler({ user: { id: 'u1' }, params: {}, ...req } as never, res as never).then(() => res);
}

describe('the sites a person keeps always shown', () => {
  it('adds, lists and removes a site of the signed-in person', async () => {
    const handlers = createPictureSiteHandlers(fakeStore());
    expect((await call(handlers.add, { body: { site: 'static.example.com' } })).body).toEqual({
      sites: ['static.example.com'],
    });
    expect((await call(handlers.list, {})).body).toEqual({ sites: ['static.example.com'] });
    expect((await call(handlers.remove, { params: { site: 'static.example.com' } })).body).toEqual({
      sites: [],
    });
  });

  it('refuses anything but one host name: no wildcard, address or path', async () => {
    const store = fakeStore();
    const handlers = createPictureSiteHandlers(store);
    for (const site of ['*.example.com', 'https://example.com', 'example.com/a', '', 7]) {
      expect((await call(handlers.add, { body: { site } })).code).toBe(400);
    }
    expect(store.addUserPictureSite).not.toHaveBeenCalled();
  });

  it('stops at the cap, and still takes a site it already holds', async () => {
    const full = Array.from({ length: MAX_PICTURE_SITES }, (_, i) => `s${i}.example.com`);
    const handlers = createPictureSiteHandlers(fakeStore(full));
    expect((await call(handlers.add, { body: { site: 'new.example.com' } })).code).toBe(400);
    expect((await call(handlers.add, { body: { site: 's0.example.com' } })).code).toBe(200);
  });
});

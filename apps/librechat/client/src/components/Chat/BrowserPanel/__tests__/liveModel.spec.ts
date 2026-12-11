import {
  badgeOf,
  isBlankTab,
  liveSummary,
  originPath,
  parseLiveState,
  pictureAgeSeconds,
  profileLabel,
  resolveSelection,
  shortProfileName,
} from '../liveModel';
import type { LiveState } from '../liveModel';

const T1 = 'A'.repeat(32);
const T2 = 'B'.repeat(32);
const T3 = 'C'.repeat(32);

const tab = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: 'Title',
  url: 'https://example.com/path',
  front: false,
  picture: null,
  withheld: null,
  history: null,
  ...over,
});

const raw = {
  at: 1_000,
  profiles: [
    {
      name: 'browser',
      label: { it: 'Principale', en: 'Main' },
      running: true,
      handoff: false,
      handoffProfile: 'main',
      tabs: [
        tab(T1, {
          front: true,
          picture: { at: 900 },
          history: {
            current: 1,
            entries: [
              { title: 'a', url: 'https://example.com/a' },
              { title: 'b', url: 'https://example.com/b' },
              { title: 'c', url: 'https://example.com/c' },
            ],
          },
        }),
        tab(T2, { url: 'https://other.example/x', withheld: 'password' }),
      ],
    },
    {
      name: 'browser-two',
      label: { en: 'Two' },
      running: false,
      handoff: false,
      handoffProfile: null,
      tabs: [tab(T3)],
    },
  ],
};

describe('parseLiveState', () => {
  it("reads a picture's revision apart from its time: `at` moves on every capture, `rev` only when the image does", () => {
    const withRev = {
      ...raw,
      profiles: [
        {
          ...raw.profiles[0],
          tabs: [{ ...raw.profiles[0].tabs[0], picture: { at: 950, rev: 7 } }],
        },
      ],
    };
    const state = parseLiveState(withRev) as LiveState;
    expect(state.profiles[0].tabs[0].picture).toEqual({ at: 950, rev: 7 });
    const odd = parseLiveState({
      ...withRev,
      profiles: [
        {
          ...withRev.profiles[0],
          tabs: [{ ...withRev.profiles[0].tabs[0], picture: { at: 950, rev: 'x' } }],
        },
      ],
    }) as LiveState;
    expect(odd.profiles[0].tabs[0].picture).toEqual({ at: 950, rev: 950 });
  });

  it('reads profiles, tabs, pictures, withheld reasons and history from the payload', () => {
    const state = parseLiveState(raw) as LiveState;
    expect(state.at).toBe(1_000);
    expect(state.profiles.map((profile) => profile.name)).toEqual(['browser', 'browser-two']);
    // A service that does not send a revision (an older one) is read as "a new image whenever `at` moves".
    expect(state.profiles[0].tabs[0].picture).toEqual({ at: 900, rev: 900 });
    expect(state.profiles[0].tabs[0].history?.current).toBe(1);
    expect(state.profiles[0].tabs[1].withheld).toBe('password');
    expect(state.profiles[0].handoffProfile).toBe('main');
  });

  it('shows no tab of a profile that is off, whatever the payload says', () => {
    const state = parseLiveState(raw) as LiveState;
    expect(state.profiles[1].running).toBe(false);
    expect(state.profiles[1].tabs).toEqual([]);
  });

  it('refuses what is not a state and drops what is not a profile or a tab', () => {
    expect(parseLiveState(null)).toBeNull();
    expect(parseLiveState({ profiles: 'x' })).toBeNull();
    const state = parseLiveState({
      at: 1,
      profiles: [
        { name: 'Bad Name', running: true, tabs: [] },
        { name: 'ok', running: true, tabs: [tab('short'), tab(T1)] },
        7,
      ],
    }) as LiveState;
    expect(state.profiles).toHaveLength(1);
    expect(state.profiles[0].tabs.map((t) => t.id)).toEqual([T1]);
  });

  it('keeps an unknown withheld reason withheld, clamps a history index and drops a bad hand-off name', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          running: true,
          handoffProfile: '../x',
          tabs: [
            tab(T1, {
              withheld: 'something-new',
              history: { current: 99, entries: [{ title: 'a', url: 'u' }] },
            }),
          ],
        },
      ],
    }) as LiveState;
    expect(state.profiles[0].tabs[0].withheld).toBe('unreadable');
    expect(state.profiles[0].tabs[0].history?.current).toBe(0);
    expect(state.profiles[0].handoffProfile).toBeNull();
  });

  it('works with a single profile of any name', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [{ name: 'only-one', label: {}, running: true, tabs: [] }],
    }) as LiveState;
    expect(state.profiles).toHaveLength(1);
    expect(profileLabel(state.profiles[0], 'it')).toBe('only-one');
  });
});

describe('rules the panel shares', () => {
  const state = parseLiveState(raw) as LiveState;

  it('labels a profile in the reader language, falling back to the other one and then to the name', () => {
    expect(profileLabel(state.profiles[0], 'it-IT')).toBe('Principale');
    expect(profileLabel(state.profiles[0], 'en')).toBe('Main');
    expect(profileLabel(state.profiles[1], 'it')).toBe('Two');
  });

  it('counts running profiles and the tabs only of those', () => {
    expect(liveSummary(state)).toEqual({ running: 1, tabs: 2 });
    expect(liveSummary(null)).toEqual({ running: 0, tabs: 0 });
  });

  it('badges a withheld picture with its reason before anything else, then the front tab', () => {
    expect(badgeOf({ withheld: 'challenge', front: true })).toEqual({
      kind: 'withheld',
      reason: 'challenge',
    });
    expect(badgeOf({ withheld: null, front: true })).toEqual({ kind: 'front' });
    expect(badgeOf({ withheld: null, front: false })).toEqual({ kind: 'idle' });
  });

  it('compares addresses by origin and path', () => {
    expect(originPath('https://a.example/x/?q=1#f')).toBe('https://a.example/x');
    expect(originPath('nonsense')).toBe('');
  });

  it('selects the requested tab by id, else by site (the front one first), else the front tab, else the first running profile', () => {
    expect(resolveSelection(state, { profile: 'browser', tabId: T2 })?.tab?.id).toBe(T2);
    expect(resolveSelection(state, { profile: 'browser', host: 'other.example' })?.tab?.id).toBe(
      T2,
    );
    expect(resolveSelection(state, { profile: 'browser', host: 'nowhere.test' })?.tab?.id).toBe(T1);
    expect(resolveSelection(state, { profile: 'browser-two' })?.profile.name).toBe('browser-two');
    expect(resolveSelection(state, { profile: 'gone' })?.profile.name).toBe('browser');
    expect(resolveSelection(state, null)?.tab?.id).toBe(T1);
    expect(resolveSelection(null, null)).toBeNull();
  });

  it('ages a picture from the service clock and the time since the state arrived, so a skewed page clock does not show', () => {
    // The service took the picture 12 s before its own state; the state arrived 3 s ago here.
    expect(pictureAgeSeconds({ at: 20_000, profiles: [] }, 100_000, 8_000, 103_000)).toBe(15);
    expect(pictureAgeSeconds({ at: 1_000, profiles: [] }, 0, 5_000, 0)).toBe(0);
  });
});

describe('the closed-door reasons and the per-profile picture switch', () => {
  it('reads a denied or sensitive tab and a profile whose pictures are off; a profile that says nothing has pictures', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: {},
          running: true,
          pictures: false,
          tabs: [
            {
              id: T1,
              title: 'Hidden page',
              url: 'https://x.example/',
              front: true,
              withheld: 'private',
              history: null,
            },
            {
              id: 'B'.repeat(32),
              title: 'Hidden page',
              url: 'https://y.example/',
              front: false,
              withheld: 'sensitive',
              history: null,
            },
          ],
        },
        { name: 'q', label: {}, running: false, tabs: [] },
      ],
    }) as LiveState;
    expect(state.profiles.map((p) => p.pictures)).toEqual([false, true]);
    expect(state.profiles[0].tabs.map((t) => t.withheld)).toEqual(['private', 'sensitive']);
  });
});

describe('one name per profile', () => {
  it("shortens a mount's title the way the live service shortens its label", () => {
    expect(shortProfileName('Chrome personale')).toBe('Personale');
    expect(shortProfileName('Vortex Chrome')).toBe('Vortex');
    expect(shortProfileName('Chrome')).toBe('Chrome');
    expect(shortProfileName('browser-work')).toBe('Browser-work');
  });
});

describe('a blank tab', () => {
  it('is an empty address, about:blank or the new-tab page, and only when nothing withholds it', () => {
    for (const url of ['about:blank', 'chrome://newtab/', '', '  ']) {
      expect(isBlankTab({ url, withheld: null })).toBe(true);
    }
    expect(isBlankTab({ url: 'about:blank', withheld: 'private' })).toBe(false);
    expect(isBlankTab({ url: 'https://example.com/', withheld: null })).toBe(false);
  });
});

describe('who holds a profile', () => {
  it('is the person when the stream says so, anyone else otherwise, and nobody when it is free', () => {
    const read = (extra: Record<string, unknown>) =>
      parseLiveState({ at: 1, profiles: [{ name: 'a', running: true, tabs: [], ...extra }] })
        ?.profiles[0].handoffBy;
    expect(read({ handoff: true, handoffBy: 'person' })).toBe('person');
    expect(read({ handoff: true, handoffBy: 'other' })).toBe('other');
    expect(read({ handoff: true })).toBe('other');
    expect(read({ handoff: true, handoffBy: 'whoever' })).toBe('other');
    expect(read({ handoff: false, handoffBy: 'person' })).toBeNull();
  });
});

import {
  accentInUse,
  contrast,
  eagerBudget,
  lineDiff,
  paletteProblems,
  showValue,
  stageImage,
  EMPTY_STAGED,
  buildRequest,
  currentValue,
  fromLines,
  pathText,
  pick,
  stage,
  stageFile,
  stagedCount,
  toLines,
} from '../ops';

const config = { features: { watch: true }, voices: [{ label: 'Aria', servers: ['a', 'b'] }] };

describe('staged edits', () => {
  it('stages a value, reads it back over the configuration, and counts it', () => {
    const next = stage(EMPTY_STAGED, config, ['features', 'watch'], false);
    expect(currentValue(config, next, ['features', 'watch'])).toBe(false);
    expect(currentValue(config, next, ['voices', 0, 'label'])).toBe('Aria');
    expect(stagedCount(next)).toBe(1);
  });

  it('takes an edit away when the value goes back to what the configuration holds', () => {
    const once = stage(EMPTY_STAGED, config, ['voices', 0, 'servers'], ['a']);
    expect(stagedCount(once)).toBe(1);
    expect(stagedCount(stage(once, config, ['voices', 0, 'servers'], ['a', 'b']))).toBe(0);
  });

  it('stages a file only while its text differs from the original', () => {
    const once = stageFile(EMPTY_STAGED, 'old', 'prompts/voice/chat.md', 'new');
    expect(once.files).toEqual({ 'prompts/voice/chat.md': 'new' });
    expect(stageFile(once, 'old', 'prompts/voice/chat.md', 'old').files).toEqual({});
  });

  it('builds the request the service takes: set operations, files, the revision, a trimmed note', () => {
    let staged = stage(EMPTY_STAGED, config, ['features', 'watch'], false);
    staged = stageFile(staged, '', 'prompts/voice/chat.md', 'text');
    expect(buildRequest(staged, 'abc', '  because  ')).toEqual({
      ops: [{ op: 'set', path: ['features', 'watch'], value: false }],
      files: [{ path: 'prompts/voice/chat.md', content: 'text' }],
      expectedRevision: 'abc',
      note: 'because',
    });
    expect(buildRequest(staged, 'abc', '   ')).not.toHaveProperty('note');
  });
});

describe('text helpers', () => {
  it('picks the language, falling back to English', () => {
    expect(pick({ en: 'Voices', it: 'Voci' }, 'it-IT')).toBe('Voci');
    expect(pick({ en: 'Voices' }, 'it')).toBe('Voices');
    expect(pick(undefined, 'en')).toBe('');
  });

  it('writes a path the way the service does, and a list as lines and back', () => {
    expect(pathText(['voices', 0, 'avatar', 'hue'])).toBe('voices[0].avatar.hue');
    expect(toLines(['a', 'b'])).toBe('a\nb');
    expect(toLines(undefined)).toBe('');
    expect(fromLines(' a \n\n b\n')).toEqual(['a', 'b']);
  });
});

describe('review diff', () => {
  it('diffs two texts line by line', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'same', text: 'c' },
    ]);
    expect(lineDiff('', 'x').map((l) => l.type)).toEqual(['del', 'add']);
    expect(showValue(['a', 'b'])).toBe('["a","b"]');
    expect(showValue(undefined)).toBe('-');
  });

  it('keeps the original of a staged file for the review, and stages images next to files', () => {
    let staged = stageFile(EMPTY_STAGED, 'old', 'legal/privacy.md', 'new');
    staged = stageImage(staged, 'brand/avatars/chat.png', {
      base64: 'AAAA',
      dataUrl: 'data:image/png;base64,AAAA',
    });
    expect(staged.originals['legal/privacy.md']).toBe('old');
    expect(stagedCount(staged)).toBe(2);
    expect(buildRequest(staged, 'r').files).toEqual([
      { path: 'legal/privacy.md', content: 'new' },
      { path: 'brand/avatars/chat.png', base64: 'AAAA' },
    ]);
  });
});

describe('palette contrast', () => {
  it('measures the WCAG ratio and refuses anything that is not #rrggbb', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 1);
    expect(contrast('red', '#ffffff')).toBeNull();
  });

  it('lists the entries under 4.5:1 after the staged edits, light and dark', () => {
    const palette = {
      a: {
        fg: '#000000',
        bg: '#ffffff',
        ring: '#888888',
        dark: { fg: '#ffffff', bg: '#000000', ring: '#888888' },
      },
    };
    const cfg = { brand: { palette } };
    expect(paletteProblems(cfg, EMPTY_STAGED)).toEqual([]);
    const staged = stage(EMPTY_STAGED, cfg, ['brand', 'palette', 'a', 'dark', 'bg'], '#eeeeee');
    expect(paletteProblems(cfg, staged)).toMatchObject([{ name: 'a', theme: 'dark' }]);
  });
});

describe('the eager budget', () => {
  const catalog = {
    servers: {
      s: [
        { name: 'a', key: 'a_mcp_s', cost: 100 },
        { name: 'b', key: 'b_mcp_s', cost: 50 },
      ],
    },
    own: { tool_search: 671, subagent: 465 },
  };
  it('adds the up-front tools, tool_search when something waits behind it, subagent when it can hand work on', () => {
    expect(eagerBudget({ servers: ['s'], eager: ['a_mcp_s'] }, catalog).total).toBe(100 + 671);
    expect(eagerBudget({ servers: ['s'], eager: ['a_mcp_s', 'b_mcp_s'] }, catalog).total).toBe(150);
    expect(
      eagerBudget({ servers: ['s'], eager: ['a_mcp_s', 'b_mcp_s'], subagents: {} }, catalog).total,
    ).toBe(150 + 465);
    expect(eagerBudget({ servers: ['s'], eager: ['gone_mcp_s'] }, catalog).unmeasured).toEqual([
      'gone_mcp_s',
    ]);
  });
});

describe('a setting taken away (LOR-730)', () => {
  it('builds an unset for a value staged as undefined, and a set for every other value', () => {
    const withDefault = { roles: [{ name: 'Staff', agents: ['codex'], defaultAgent: 'codex' }] };
    let staged = stage(EMPTY_STAGED, withDefault, ['roles', 0, 'defaultAgent'], undefined);
    staged = stage(staged, withDefault, ['roles', 0, 'agents'], ['codex', 'omp']);
    expect(buildRequest(staged, 'rev-1').ops).toEqual([
      { op: 'unset', path: ['roles', 0, 'defaultAgent'] },
      { op: 'set', path: ['roles', 0, 'agents'], value: ['codex', 'omp'] },
    ]);
  });

  it('stages nothing for taking away what is not there', () => {
    expect(
      stagedCount(stage(EMPTY_STAGED, { roles: [{}] }, ['roles', 0, 'defaultAgent'], undefined)),
    ).toBe(0);
  });
});

describe('the accent in use', () => {
  it('reads the rgb triple the page draws with as a hex colour, and nothing for an unusable value', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    root.style.setProperty('--accent-primary', '18 110 107');
    expect(accentInUse(root)).toBe('#126e6b');
    root.style.setProperty('--accent-primary', 'not a colour');
    expect(accentInUse(root)).toBeNull();
    root.remove();
  });
});

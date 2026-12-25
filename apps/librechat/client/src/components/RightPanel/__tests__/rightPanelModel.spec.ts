import {
  CHAT_MIN_WIDTH,
  PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  fitsBeside,
  clampWidth,
  intentFromSearch,
  keyboardWidth,
  maxWidthFor,
  pickMode,
  readWidth,
  widthKey,
  withoutDeepLink,
  writeWidth,
} from '../rightPanelModel';

describe('widths', () => {
  it('clamps to the panel bounds and rounds', () => {
    expect(clampWidth(10)).toBe(PANEL_MIN_WIDTH);
    expect(clampWidth(5000)).toBe(PANEL_MAX_WIDTH);
    expect(clampWidth(400.6)).toBe(401);
    expect(clampWidth(900, 500)).toBe(500);
    // A bound under the minimum cannot shrink a panel below it.
    expect(clampWidth(400, 100)).toBe(PANEL_MIN_WIDTH);
  });

  it('keeps the chat its share beside a column, and lets a sheet take the row', () => {
    expect(maxWidthFor('column', 900)).toBe(900 - CHAT_MIN_WIDTH);
    expect(maxWidthFor('column', 2400)).toBe(PANEL_MAX_WIDTH);
    expect(maxWidthFor('column', 500)).toBe(PANEL_MIN_WIDTH);
    expect(maxWidthFor('sheet', 390)).toBe(390);
  });

  it('is a sheet on a phone and a column everywhere else, with the narrowest panel needing 680px', () => {
    expect(pickMode(true)).toBe('sheet');
    expect(pickMode(false)).toBe('column');
    expect(fitsBeside(PANEL_MIN_WIDTH + CHAT_MIN_WIDTH)).toBe(true);
    expect(fitsBeside(PANEL_MIN_WIDTH + CHAT_MIN_WIDTH - 1)).toBe(false);
  });

  it('moves by arrow keys towards the left, in steps of 20 (80 with Shift), and Home and End go to the ends', () => {
    expect(keyboardWidth('ArrowLeft', false, 400, 700)).toBe(420);
    expect(keyboardWidth('ArrowRight', false, 400, 700)).toBe(380);
    expect(keyboardWidth('ArrowLeft', true, 400, 700)).toBe(480);
    expect(keyboardWidth('ArrowRight', true, 400, 700)).toBe(320);
    expect(keyboardWidth('ArrowLeft', false, 700, 700)).toBe(700);
    expect(keyboardWidth('ArrowRight', false, PANEL_MIN_WIDTH, 700)).toBe(PANEL_MIN_WIDTH);
    expect(keyboardWidth('Home', false, 400, 700)).toBe(PANEL_MIN_WIDTH);
    expect(keyboardWidth('End', false, 400, 650)).toBe(650);
    expect(keyboardWidth('a', false, 400, 700)).toBeNull();
  });
});

describe('the width kept per panel', () => {
  beforeEach(() => localStorage.clear());

  it('starts at the panel default and keeps what was written, rounded', () => {
    expect(readWidth(localStorage, 'browser')).toBe(PANEL_DEFAULT_WIDTH.browser);
    writeWidth(localStorage, 'browser', 512.4);
    expect(localStorage.getItem(widthKey('browser'))).toBe('512');
    expect(readWidth(localStorage, 'browser')).toBe(512);
  });

  it('reads a kept width back inside the bounds, and falls back on anything that is not a width', () => {
    localStorage.setItem(widthKey('browser'), '9000');
    expect(readWidth(localStorage, 'browser')).toBe(PANEL_MAX_WIDTH);
    localStorage.setItem(widthKey('browser'), 'wide');
    expect(readWidth(localStorage, 'browser')).toBe(PANEL_DEFAULT_WIDTH.browser);
    localStorage.setItem(widthKey('browser'), '-4');
    expect(readWidth(localStorage, 'browser')).toBe(PANEL_DEFAULT_WIDTH.browser);
    expect(readWidth(undefined, 'browser')).toBe(PANEL_DEFAULT_WIDTH.browser);
  });
});

describe('deep links', () => {
  it('?browser=<profile> opens the browser panel on it; &control=1 on its screen; &ask=<gate> on that question', () => {
    expect(intentFromSearch('?browser=personal', 1)).toEqual({
      browser: { profile: 'personal', control: false, ask: null },
      stamp: 1,
    });
    expect(intentFromSearch('?browser=personal&control=1', 2)?.browser).toEqual({
      profile: 'personal',
      control: true,
      ask: null,
    });
    expect(intentFromSearch('?browser=work&ask=gate_9-a', 3)?.browser).toEqual({
      profile: 'work',
      control: false,
      ask: 'gate_9-a',
    });
    // Only `1` is control: a link cannot be coaxed into it by another value.
    expect(intentFromSearch('?browser=work&control=true', 4)?.browser?.control).toBe(false);
  });

  it('?ask=<gate> alone names a question of no profile; ?task=<run> alone opens nothing', () => {
    expect(intentFromSearch('?ask=gate-1', 5)).toEqual({ ask: 'gate-1', stamp: 5 });
    expect(intentFromSearch('?task=ENG-672', 6)).toBeNull();
  });

  it('ignores a value that is not the shape a route accepts, so nothing unchecked reaches a lookup', () => {
    expect(intentFromSearch('?browser=../etc', 1)).toBeNull();
    expect(intentFromSearch('?browser=A%20B', 1)).toBeNull();
    expect(intentFromSearch('?browser=' + 'a'.repeat(41), 1)).toBeNull();
    expect(intentFromSearch('?ask=%3Cscript%3E', 1)).toBeNull();
    expect(intentFromSearch('?browser=personal&ask=%3Cx%3E', 1)?.browser?.ask).toBeNull();
    expect(intentFromSearch('', 1)).toBeNull();
    expect(intentFromSearch('?model=x', 1)).toBeNull();
  });

  it('drops only the deep-link parameters from the address, and says when there were none', () => {
    expect(withoutDeepLink('?browser=a&control=1&ask=g&model=m&x=1')).toBe('model=m&x=1');
    expect(withoutDeepLink('?browser=a')).toBe('');
    expect(withoutDeepLink('?model=m')).toBeNull();
    expect(withoutDeepLink('')).toBeNull();
  });
});

import { setTimeout as delay } from 'node:timers/promises';
import type { Page, Route } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, getAccessToken, requestJson, sendMessage } from './helpers';
import { closeContext, expect, test } from './fixtures';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import cleanupUser from '../../setup/cleanupUser';
import { getE2EUser } from '../../setup/user';
import { clearUserConversations } from './db';

/**
 * A load must paint the skeleton and then the screen, never something it later replaces. The answers
 * the screen is drawn from are held back, every painted frame is read, and the run fails on text of
 * the stock app, on a painted element that moves, changes its icon or goes away, and past a small
 * layout-shift budget. Each page is loaded twice.
 */

const VOICE = 'Homebase Voice';
/** Never drawn here: the new chat is headed by the voice's name. */
const WELCOME = 'Welcome to Homebase';
/** What the app paints when it reads a missing answer as the upstream default. */
const STOCK = ['LibreChat', 'Select a model', 'Select an agent', 'Presets', WELCOME];
const SHIFT_BUDGET = 0.02;

/** How long each answer is held: apart, so that a screen drawn from a part of them would show. */
const DELAYS: Array<[RegExp, number]> = [
  [/\/api\/roles\/[^?]+$/, 500],
  [/\/api\/endpoints$/, 800],
  [/\/api\/agents(\?.*)?$/, 1800],
];
const CONFIG_DELAY = 1200;

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
];

declare global {
  interface Window {
    __paint: PaintRecord;
  }
}

type PaintRecord = {
  frames: number;
  /** The last frame's time at which what is painted changed. */
  changedAt: number;
  stock: string[];
  moved: string[];
  gone: string[];
  shift: number;
  skeleton: boolean;
};

/** Reads each frame before it is painted: what is on screen, where, and with which icon. */
function watchPaint(stock: string[]) {
  type Seen = { box: number[]; icon: string };
  const seen = new Map<string, Seen>();
  const record = {
    frames: 0,
    changedAt: 0,
    stock: [] as string[],
    moved: [] as string[],
    gone: [] as string[],
    shift: 0,
    skeleton: false,
  };
  let last = new Map<string, Seen>();

  const note = (list: string[], entry: string) => {
    if (!list.includes(entry)) {
      list.push(entry);
    }
  };

  /** On screen and on top: what the skeleton covers is not painted for the person. */
  const painted = (el: Element): DOMRect | null => {
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) {
      return null;
    }
    if (box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) {
      return null;
    }
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      return null;
    }
    const x = Math.min(innerWidth - 1, Math.max(0, box.left + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.top + box.height / 2));
    const top = document.elementFromPoint(x, y);
    return top != null && (el.contains(top) || top.contains(el)) ? box : null;
  };

  const iconOf = (el: Element): string =>
    [el, ...el.querySelectorAll('svg, img, textarea')]
      .map((node) => {
        if (node instanceof HTMLImageElement) {
          return node.getAttribute('src') ?? '';
        }
        if (node instanceof SVGElement) {
          return `${node.getAttribute('class')} ${node.querySelector('path')?.getAttribute('d')}`;
        }
        return node instanceof HTMLTextAreaElement ? node.placeholder : '';
      })
      .filter(Boolean)
      .join('|');

  const readText = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const texts: Array<[string, Element]> = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent != null && node.textContent?.trim()) {
        texts.push([node.textContent, parent]);
      }
    }
    for (const el of document.querySelectorAll('[aria-label], [placeholder]')) {
      texts.push([el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? '', el]);
    }
    for (const [text, el] of texts) {
      const hit = stock.find((word) => text.includes(word));
      if (hit != null && painted(el) != null) {
        note(record.stock, hit);
      }
    }
  };

  const frame = () => {
    record.frames++;
    if (document.body != null) {
      record.skeleton ||= document.querySelector('[data-skeleton] .sk') != null;
      readText();
      const now = new Map<string, Seen[]>();
      const elements = document.querySelectorAll(
        'button, a[href], textarea, h1, h2, h3, img, [data-testid="convo-item"], [data-testid="landing-identity-pending"]',
      );
      for (const el of elements) {
        const box = painted(el);
        if (box == null) {
          continue;
        }
        const name =
          el.getAttribute('aria-label') ??
          el.getAttribute('data-testid') ??
          el.getAttribute('src') ??
          el.textContent?.trim().slice(0, 40);
        const key = `${el.tagName.toLowerCase()} "${name}"`;
        const entry = { box: [box.x, box.y, box.width, box.height], icon: iconOf(el) };
        now.set(key, [...(now.get(key) ?? []), entry]);
      }
      /* A name two elements share cannot be followed from one frame to the next. */
      const single = new Map<string, Seen>();
      for (const [key, entries] of now) {
        if (entries.length === 1) {
          single.set(key, entries[0]);
        }
      }
      for (const [key, entry] of single) {
        const before = seen.get(key);
        if (before != null) {
          if (before.box.some((value, i) => Math.abs(value - entry.box[i]) > 1)) {
            note(record.moved, `${key} moved from ${before.box} to ${entry.box}`);
          }
          if (before.icon !== entry.icon) {
            note(record.moved, `${key} changed its icon`);
          }
        }
        seen.set(key, entry);
      }
      const changed =
        single.size !== last.size ||
        [...single].some(([key, entry]) => last.get(key)?.box.join() !== entry.box.join());
      if (changed) {
        record.changedAt = performance.now();
        last = single;
      }
      record.gone = [...seen.keys()].filter((key) => !now.has(key));
    }
    requestAnimationFrame(frame);
  };

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as Array<
      PerformanceEntry & { value: number; hadRecentInput: boolean }
    >) {
      if (!entry.hadRecentInput) {
        record.shift += entry.value;
      }
    }
  }).observe({ type: 'layout-shift', buffered: true });
  Object.assign(window, { __paint: record });
  requestAnimationFrame(frame);
}

/** The stock test config, narrowed to a product's: one voice, no selector, no Preset, its own footer. */
async function productHead(page: Page, agentId: string, extra: object = {}) {
  await page.route(/\/api\/config(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await delay(CONFIG_DELAY);
    await route.fulfill({
      response,
      json: {
        ...config,
        ...extra,
        customFooter: 'Homebase',
        voicePicker: false,
        interface: {
          ...config.interface,
          modelSelect: false,
          presets: false,
          customWelcome: WELCOME,
        },
        modelSpecs: {
          prioritize: true,
          enforce: false,
          list: [
            {
              name: 'homebase-voice',
              label: VOICE,
              default: true,
              preset: { endpoint: 'agents', agent_id: agentId },
            },
          ],
        },
      },
    });
  });
  for (const [url, ms] of DELAYS) {
    await page.route(url, async (route) => {
      await delay(ms);
      await route.fallback();
    });
  }
}

/** Removes the device's copy with the app gone from the page: one still reading writes it back. `/health` is the same origin and runs no app. */
async function dropBootCopy(page: Page) {
  await page.goto('/health');
  await page.evaluate(() => localStorage.removeItem('boot-copy'));
}

/** Loads the page and reads its paint until nothing has changed for two seconds. */
async function loadAndRead(page: Page, load: () => Promise<unknown>): Promise<PaintRecord> {
  await load();
  await expect(page.getByTestId('boot-screen')).toHaveCount(0, { timeout: 30000 });
  await page.waitForFunction(() => {
    const { changedAt } = window.__paint;
    return changedAt > 0 && performance.now() - changedAt > 2000;
  });
  return page.evaluate(() => window.__paint);
}

function expectStill(record: PaintRecord, load: string) {
  expect(record.frames, `${load}: frames read`).toBeGreaterThan(30);
  expect.soft(record.skeleton, `${load}: the skeleton shows first`).toBe(true);
  expect.soft(record.stock, `${load}: stock text painted`).toEqual([]);
  expect.soft(record.moved, `${load}: painted elements that changed`).toEqual([]);
  expect.soft(record.gone, `${load}: painted elements that went away`).toEqual([]);
  expect.soft(record.shift, `${load}: layout shift`).toBeLessThan(SHIFT_BUDGET);
}

async function createVoice(page: Page) {
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  const agent = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: VOICE,
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  return agent.id;
}

async function removeVoice(page: Page, agentId: string) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.goto(NEW_CHAT_PATH);
  const token = await getAccessToken(page);
  await requestJson(page, { path: `/api/agents/${agentId}`, token, method: 'DELETE' });
}

test.use({ contextOptions: { reducedMotion: 'reduce' } });

for (const viewport of VIEWPORTS) {
  test.describe(`first paint at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('a new chat, a conversation and Settings show the skeleton and then themselves', async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const agentId = await createVoice(page);
      try {
        /* Chats other specs left behind sit in groups of their own, which other reads fill. */
        await clearUserConversations(getE2EUser().email);
        await productHead(page, agentId);
        /* The copy the first visit kept holds the stock config, and would be drawn before this head's answer. */
        await dropBootCopy(page);
        await page.goto(NEW_CHAT_PATH);
        await expect(page.getByTestId('boot-screen')).toHaveCount(0, { timeout: 30000 });
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await sendMessage(page, 'E2E_REPLY:first paint');
        await expect(page).toHaveURL(/\/c\/(?!new)[\w-]+$/);
        const conversation = new URL(page.url()).pathname;

        await page.addInitScript(watchPaint, STOCK);
        for (const path of [NEW_CHAT_PATH, conversation, '/settings']) {
          /* The first of the two is a cold one; the reload draws from what it kept. */
          await dropBootCopy(page);
          expectStill(await loadAndRead(page, () => page.goto(path)), `${path}, first load`);
          expectStill(await loadAndRead(page, () => page.reload()), `${path}, second load`);
        }
      } finally {
        await removeVoice(page, agentId);
      }
    });
  });
}

test('a reload draws the new chat from this device before the head answers', async ({ page }) => {
  test.setTimeout(90_000);
  const agentId = await createVoice(page);
  try {
    await productHead(page, agentId);
    await dropBootCopy(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(page.getByTestId('boot-screen')).toHaveCount(0, { timeout: 30000 });
    await page.waitForFunction((id) => {
      const copy = localStorage.getItem('boot-copy') ?? '';
      return copy.includes('homebase-voice') && copy.includes(id);
    }, agentId);

    /* The head never answers again: whatever is drawn now comes from the copy. */
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.route(/\/api\/(config|roles|endpoints|agents)(\/|\?|$)/, () => undefined);
    await page.reload();

    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect(page.getByTestId('boot-screen')).toHaveCount(0);
    await expect(page.getByRole('main').getByText(VOICE, { exact: true })).toBeVisible();

    await page.unrouteAll({ behavior: 'ignoreErrors' });
  } finally {
    await removeVoice(page, agentId);
  }
});

/* The chats are drawn from the device before the projects answer: what holds their place must be no taller than what comes. */
test('the chats do not move when the projects above them answer', async ({ page }) => {
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route(/\/api\/projects(\?.*)?$/, async (route) => {
    await held;
    await route.fulfill({ json: { projects: [], nextCursor: null } });
  });
  await page.goto(NEW_CHAT_PATH);
  const chats = page.getByRole('button', { name: 'Chats', exact: true });
  await expect(page.getByTestId('projects-placeholder')).toBeVisible({ timeout: 30_000 });
  await expect(chats).toBeVisible();
  const before = (await chats.boundingBox())?.y;

  answer();

  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  await expect(page.getByTestId('projects-placeholder')).toHaveCount(0);
  expect((await chats.boundingBox())?.y).toBe(before);
});

/* The chip reads the chat's voice by id and the account's button was split off: both used to follow the rest. */
test('a reload draws the model chip and the account button in its first frame', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const agentId = await createVoice(page);
  try {
    /* A head that offers a choice of model, so the composer has the chip. */
    const { label, model } = MOCK_ENDPOINTS[0];
    await productHead(page, agentId, {
      modelChoices: [
        {
          id: label,
          providerId: label,
          label,
          kind: 'api',
          models: [{ id: model, label: model, ref: `${label}/${model}`, endpoint: label }],
        },
      ],
    });
    await dropBootCopy(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(page.getByTestId('model-chip-button')).toBeVisible({ timeout: 30_000 });
    await page.waitForFunction(
      (id) => (localStorage.getItem('boot-copy') ?? '').includes(`"agent","${id}"`),
      agentId,
    );

    await page.addInitScript(() => {
      const look = () => {
        const app = document.querySelector('[data-testid="nav-user"], textarea');
        if (app != null && getComputedStyle(app).visibility === 'visible') {
          const seen = ['model-chip-button', 'nav-user'].filter(
            (id) => document.querySelector(`[data-testid="${id}"]`) != null,
          );
          Object.assign(window, { __firstFrame: seen });
          return;
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    /* The voice never answers again: what the chip is drawn from is what the device kept. */
    await page.route(`**/api/agents/${agentId}`, () => undefined);
    await page.reload();

    await expect
      .poll(() => page.evaluate(() => (window as { __firstFrame?: string[] }).__firstFrame), {
        timeout: 30_000,
      })
      .toEqual(['model-chip-button', 'nav-user']);
  } finally {
    await removeVoice(page, agentId);
  }
});

test('signing out removes what the device kept', async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const user = getSecondaryE2EUser();
  await cleanupUser(user);
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  try {
    const registered = await context.request.post('/api/auth/register', {
      data: { ...user, confirm_password: user.password },
    });
    expect(registered.ok()).toBe(true);
    const signedIn = await context.request.post('/api/auth/login', {
      data: { email: user.email, password: user.password },
    });
    expect(signedIn.ok()).toBe(true);

    await page.goto(NEW_CHAT_PATH);
    await page.waitForFunction(() => localStorage.getItem('boot-copy') != null);

    await page.getByTestId('nav-user').click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
    await page.waitForURL(/\/login/);

    expect(await page.evaluate(() => localStorage.getItem('boot-copy'))).toBeNull();
  } finally {
    await closeContext(context);
    await cleanupUser(user);
  }
});

const CONFIG = /\/api\/config(\?.*)?$/;

/**
 * Keeps the config from the app until Retry. The route stays on until then: removing it would let a
 * held request through, and the app would draw by itself under the test's click.
 */
async function breakConfig(page: Page, answer: (route: Route) => Promise<void> | undefined) {
  let broken = true;
  await page.route(CONFIG, (route) => (broken ? answer(route) : route.fallback()));
  return async () => {
    const error = page.getByTestId('boot-error');
    await expect(error).toBeVisible({ timeout: 30_000 });
    broken = false;
    await error.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect(error).toHaveCount(0);
  };
}

test('a config that cannot be read ends the skeleton with a retry', async ({ page }) => {
  test.setTimeout(60_000);
  const retry = await breakConfig(page, (route) => route.fulfill({ status: 500, json: {} }));
  await page.goto(NEW_CHAT_PATH);

  await retry();
});

/* No answer is no error: the deadline ends it, and only a reload asks again. */
test('a config that never answers ends the skeleton with a retry', async ({ page }) => {
  test.setTimeout(60_000);
  const retry = await breakConfig(page, () => undefined);
  await page.clock.install();
  /* Asked with the session's token: the deadline of the signed-in boot is running by then. */
  const asked = page.waitForRequest(
    (request) => CONFIG.test(request.url()) && request.headers().authorization != null,
  );
  await page.goto(NEW_CHAT_PATH);
  await asked;
  await page.clock.fastForward(31_000);

  await retry();
});

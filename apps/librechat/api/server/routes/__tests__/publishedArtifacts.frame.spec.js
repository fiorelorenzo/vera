/**
 * The standard frame, measured in a real Chromium (LOR-758): two artifacts written with different margins open with the same
 * insets and the same ground, light and dark, on a desktop and at 390px, in the head's frame and in a tab of their own. The
 * route is the real one, under the real security headers; a stand-in head page frames the shell the way the viewer does.
 *
 * What is measured is where the agent's page sits: the sheet and the nested frame's boxes in the shell, and the page's own `body`
 * inside the nested frame (Playwright reads the sandboxed frame, which the head itself never could). Skipped when no Chromium is
 * installed (`CHROME_BIN`, or one of the usual paths).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createSecurityHeaders } = require('@librechat/api');
const router = require('../publishedArtifacts');
const { mintTicket } = require('~/server/services/publishedArtifacts');
const crypto = require('crypto');

const CHROME = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]
  .filter(Boolean)
  .find((candidate) => fs.existsSync(candidate));

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch {
  chromium = undefined;
}

/** Two pages that disagree about everything the frame owns: the outer margin on `html` and `body`, a ground of their own. */
const PAGES = {
  'margin-heavy':
    '<!doctype html><html><head><meta charset="utf-8"><title>a</title><style>html{margin:60px}body{margin:90px;background:rgb(224,240,255);color:rgb(10,10,10)}</style></head><body><p id="mark">heavy</p></body></html>',
  'margin-none': '<!doctype html><title>b</title><p id="mark">bare</p>',
  /** What the agent's script can reach from inside the frame: nothing of the shell it sits in or of the head above it. */
  'probe-one':
    '<!doctype html><title>p</title><p id="mark">pending</p><script>const r={};for(const [n,f] of [["parent",()=>parent.document.title],["top",()=>top.document.title],["topStorage",()=>top.localStorage.length],["storage",()=>localStorage.length],["cookie",()=>document.cookie]]){try{f();r[n]="readable"}catch(e){r[n]=e.name}}document.getElementById("mark").textContent=JSON.stringify(r)</script>',
  /** Padding on the page's own wrapper is the agent's to keep. */
  'own-wrapper':
    '<!doctype html><title>c</title><style>body{margin:40px}.w{padding:32px}</style><div class="w"><span id="mark">wrapped</span></div>',
  /** Taller than any viewport, so its sheet must grow and the head's page scroll (LOR-878). */
  tall: '<!doctype html><title>t</title><div id="mark" style="height:2400px">tall</div>',
  /** Shorter than its frame and pinned to it: it must report its own height, not the frame's. */
  short:
    '<!doctype html><title>s</title><style>html{height:100%}</style><div id="mark" style="height:120px">short</div>',
};

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'wide', width: 1600, height: 800 },
  { name: 'phone', width: 390, height: 844 },
];
/** `PAGE_FRAME_FULL`: a 16px side inset below 768px, 24px from it, no width cap, and a 20px (24px) top inset; the sheet's own padding and hairline add. */
const EXPECTED = {
  phone: { frame: 16, top: 20, pad: 16 },
  desktop: { frame: 24, top: 24, pad: 24 },
  wide: { frame: 24, top: 24, pad: 24 },
};
const GROUND = {
  light: {
    presentation: 'rgb(255, 255, 255)',
    sheet: 'rgb(255, 255, 255)',
    border: 'rgb(227, 227, 227)',
  },
  dark: { presentation: 'rgb(33, 33, 33)', sheet: 'rgb(13, 13, 13)', border: 'rgb(33, 33, 33)' },
};

/** Polls until `ready()` holds, so a test waits for what it needs to see and not for a time that is long enough on a quiet box. */
async function until(ready, what, ms = 20000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error(`gave up waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Whether `selector` is in `frame`. A frame that never gets a document to look at shows nothing, so it does not hold up the test. */
const shows = (frame, selector) =>
  Promise.race([
    frame.evaluate((sel) => Boolean(document.querySelector(sel)), selector).catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);

const describeIfBrowser = CHROME && chromium ? describe : describe.skip;

describeIfBrowser('the standard frame, measured in Chromium', () => {
  let tmp;
  let server;
  let origin;
  let browser;
  let tickets;
  /** The public link of `margin-none` (LOR-760), built at run time like the service mints it. */
  let publicPath;
  /** What the server answered, as the server saw it: no browser-side event has to arrive for a refused frame to be counted. */
  let served = [];
  const previous = { dir: process.env.TENANT_ARTIFACTS_DIR, secret: process.env.JWT_SECRET };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-frame-'));
    const root = path.join(tmp, 'root');
    for (const [slug, html] of Object.entries(PAGES)) {
      const dir = path.join(root, slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), html);
      fs.writeFileSync(
        path.join(dir, 'artifact.json'),
        JSON.stringify({
          slug,
          title: slug,
          project: 'p',
          question: 'q',
          createdAt: '2026-10-19T08:00:00Z',
          by: 'test',
        }),
      );
    }
    const linked = path.join(root, 'margin-none', 'artifact.json');
    const publicToken = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(
      linked,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(linked, 'utf8')), publicToken }),
    );
    publicPath = `/api/artifacts/public/margin-none/${publicToken}`;
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
    tickets = Object.fromEntries(Object.keys(PAGES).map((slug) => [slug, mintTicket(slug).ticket]));

    const app = express();
    app.use(createSecurityHeaders());
    /**
     * The viewer's frame, as the head draws it: the shell inside an iframe (not sandboxed: it is the route's own script-free document)
     * under a header bar. It keeps every height message from the shell's one child, as the viewer accepts them, in `window.heights`.
     */
    app.get('/head/:slug', (req, res) => {
      res
        .type('html')
        .send(
          `<!doctype html><style>html,body{margin:0}header{height:56px}iframe{display:block;border:0;width:100%;height:calc(100vh - 56px)}</style><header>head</header><iframe id="shell" src="/api/artifacts/view/${tickets[req.params.slug]}/?theme=${req.query.theme}"></iframe><script>window.heights=[];addEventListener('message',(e)=>{const s=document.getElementById('shell').contentWindow;if(e.source===s.frames[0]&&e.data&&e.data.artifactFrame==='height')window.heights.push(e.data.height)})</script>`,
        );
    });
    app.use('/api/artifacts', (req, res, next) => {
      res.on('finish', () => {
        served.push({
          url: req.originalUrl
            .replace(/view\/[^/]+/, 'view/<ticket>')
            .replace(/public\/([^/]+)\/[^/]+/, 'public/$1/<token>'),
          status: res.statusCode,
          dest: req.headers['sec-fetch-dest'],
          site: req.headers['sec-fetch-site'],
        });
      });
      next();
    });
    app.use('/api/artifacts', router);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [name, value] of [
      ['TENANT_ARTIFACTS_DIR', previous.dir],
      ['JWT_SECRET', previous.secret],
    ]) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  /** Opens `url` and measures the shell and the page inside it. */
  async function measure(url, viewport, scheme) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      colorScheme: scheme,
    });
    try {
      const page = await context.newPage();
      await page.goto(url);
      const framed = (pattern) => page.frames().find((f) => pattern.test(f.url()));
      for (let tries = 0; tries < 50 && framed(/\/index\.html/) == null; tries += 1) {
        await page.waitForTimeout(100);
      }
      const shell = framed(/\/view\/[^/]+\/(\?|$)/);
      const inner = framed(/\/index\.html/);
      expect(shell).toBeDefined();
      expect(inner).toBeDefined();
      await inner.waitForSelector('#mark');
      const outer = await shell.evaluate(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        };
        const sheet = document.querySelector('.sheet');
        return {
          sheet: box(sheet),
          frame: box(document.querySelector('iframe')),
          presentation: getComputedStyle(document.documentElement).backgroundColor,
          sheetGround: getComputedStyle(sheet).backgroundColor,
          border: getComputedStyle(sheet).borderTopColor,
          radius: getComputedStyle(sheet).borderTopLeftRadius,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
      const page_ = await inner.evaluate(() => ({
        body: document.body.getBoundingClientRect().left,
        bodyMarginTop: getComputedStyle(document.body).marginTop,
        htmlMarginTop: getComputedStyle(document.documentElement).marginTop,
        mark: document.querySelector('#mark').getBoundingClientRect().left,
        markColor: getComputedStyle(document.querySelector('#mark')).color,
        markText: document.querySelector('#mark').textContent,
        quirks: document.compatMode,
        htmlMargin: getComputedStyle(document.documentElement).marginLeft,
        bodyMargin: getComputedStyle(document.body).marginLeft,
      }));
      return { outer, page: page_ };
    } finally {
      await context.close();
    }
  }

  describe.each(['light', 'dark'])('%s', (theme) => {
    describe.each(VIEWPORTS)('$name', (viewport) => {
      const want = EXPECTED[viewport.name];

      it('puts a page with a heavy margin and a page with none at the same insets, in a tab of its own', async () => {
        const url = (slug) => `${origin}/api/artifacts/view/${tickets[slug]}/?theme=${theme}`;
        const heavy = await measure(url('margin-heavy'), viewport, theme);
        const none = await measure(url('margin-none'), viewport, theme);
        const ground = GROUND[theme];
        /** Same boxes for both pages, and the numbers the brief names (the hairline is 1px). */
        expect(heavy.outer.sheet).toEqual(none.outer.sheet);
        expect(heavy.outer.frame).toEqual(none.outer.frame);
        expect(heavy.outer.sheet.left).toBe(want.frame);
        expect(heavy.outer.sheet.top).toBe(want.top);
        expect(heavy.outer.frame.left).toBe(want.frame + 1 + want.pad);
        expect(heavy.outer.frame.top).toBe(want.top + 1 + want.pad);
        /** No width cap: the sheet runs from inset to inset on every screen. */
        expect(heavy.outer.sheet.width).toBe(viewport.width - 2 * want.frame);
        expect(heavy.outer.scrollWidth).toBeLessThanOrEqual(viewport.width);
        expect(heavy.outer.radius).toBe('12px');
        expect(heavy.outer).toMatchObject({
          presentation: ground.presentation,
          sheetGround: ground.sheet,
          border: ground.border,
        });
        /** The page's own outer margin is gone (its `body` starts at the frame's corner) and a standards-mode page stays standards-mode. */
        for (const result of [heavy, none]) {
          expect(result.page).toMatchObject({
            body: 0,
            htmlMargin: '0px',
            bodyMargin: '0px',
            htmlMarginTop: '0px',
            bodyMarginTop: '0px',
            quirks: 'CSS1Compat',
          });
        }
      });

      it('leaves what is inside the page to the agent, and shows the sheet’s ground and the theme’s text under a page that paints none', async () => {
        const wrapped = await measure(
          `${origin}/api/artifacts/view/${tickets['own-wrapper']}/?theme=${theme}`,
          viewport,
          theme,
        );
        /** `body{margin:40px}` was the page's: the frame zeroed it, the wrapper's own padding stays. */
        expect(wrapped.page.body).toBe(0);
        expect(wrapped.page.mark).toBe(32);
        const bare = await measure(
          `${origin}/api/artifacts/view/${tickets['margin-none']}/?theme=${theme}`,
          viewport,
          theme,
        );
        expect(bare.page.markColor).toBe(theme === 'dark' ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)');
        /** A page that paints both keeps both. */
        const painted = await measure(
          `${origin}/api/artifacts/view/${tickets['margin-heavy']}/?theme=${theme}`,
          viewport,
          theme,
        );
        expect(painted.page.markColor).toBe('rgb(10, 10, 10)');
      });

      it('is the same frame inside the head’s own viewer, which frames the shell under its header', async () => {
        const inHead = (slug) => `${origin}/head/${slug}?theme=${theme}`;
        const heavy = await measure(inHead('margin-heavy'), viewport, theme);
        const none = await measure(inHead('margin-none'), viewport, theme);
        expect(heavy.outer.sheet).toEqual(none.outer.sheet);
        expect(heavy.outer.frame).toEqual(none.outer.frame);
        expect(heavy.outer.sheet.left).toBe(want.frame);
        expect(heavy.page).toMatchObject({ body: 0, htmlMarginTop: '0px', bodyMarginTop: '0px' });
      });
    });
  });

  /** Opens the stand-in head on `slug` and waits for the page's first height message. */
  async function heightsOf(slug) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/head/${slug}?theme=light`);
      await page.waitForFunction(() => window.heights.length > 0, null, { timeout: 20000 });
      return await page.evaluate(() => window.heights.slice());
    } finally {
      await context.close();
    }
  }

  it('has the page tell the head how tall it is, so the head can size the sheet and scroll itself (LOR-878)', async () => {
    const tall = await heightsOf('tall');
    expect(tall[tall.length - 1]).toBe(2400);
    /** A page pinned to its frame's height still reports what it holds, not the 800px viewport it sits in. */
    const short = await heightsOf('short');
    expect(short[short.length - 1]).toBeLessThan(400);
  });

  it('follows the system setting when the shell is opened without a theme, as in a tab of its own', async () => {
    const url = `${origin}/api/artifacts/view/${tickets['margin-none']}/`;
    const dark = await measure(url, VIEWPORTS[0], 'dark');
    const light = await measure(url, VIEWPORTS[0], 'light');
    expect(dark.outer).toMatchObject({
      presentation: GROUND.dark.presentation,
      sheetGround: GROUND.dark.sheet,
    });
    expect(light.outer).toMatchObject({
      presentation: GROUND.light.presentation,
      sheetGround: GROUND.light.sheet,
    });
    expect(dark.page.markColor).toBe('rgb(255, 255, 255)');
    expect(light.page.markColor).toBe('rgb(0, 0, 0)');
  });

  it('keeps the agent’s script out of the shell and the head around it, framed by the head and in a tab of its own', async () => {
    for (const url of [
      `${origin}/head/probe-one?theme=light`,
      `${origin}/api/artifacts/view/${tickets['probe-one']}/`,
    ]) {
      const result = await measure(url, VIEWPORTS[0], 'light');
      expect(JSON.parse(result.page.markText)).toEqual({
        parent: 'SecurityError',
        top: 'SecurityError',
        topStorage: 'SecurityError',
        storage: 'SecurityError',
        cookie: 'SecurityError',
      });
    }
  });

  describe('a page of another site that holds a ticket address', () => {
    let foreign;
    let foreignOrigin;

    beforeAll(async () => {
      const other = express();
      /** The attacker's page, at the root and at a path that copies the ticket's own, so a referrer check by path alone would pass. */
      const framing = (req, res) => {
        const { slug, how } = req.query;
        const base = `${origin}/api/artifacts/view/${tickets[slug]}`;
        res
          .type('html')
          .send(
            `<!doctype html><title>other</title><iframe id="shell" ${how} src="${base}/"></iframe><iframe id="page" ${how} src="${base}/index.html"></iframe><iframe id="asset" ${how} src="${base}/index.html?theme=dark"></iframe>`,
          );
      };
      other.get('/', framing);
      other.get(/^\/api\/artifacts\/view\/.*/, framing);
      await new Promise((resolve) => {
        foreign = other.listen(0, resolve);
      });
      foreignOrigin = `http://localhost:${foreign.address().port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => (foreign ? foreign.close(resolve) : resolve()));
    });

    const HOW = [
      ['by default', ''],
      ['with no referrer', 'referrerpolicy="no-referrer"'],
      ['with the whole address as referrer', 'referrerpolicy="unsafe-url"'],
      ['with its origin as referrer', 'referrerpolicy="origin"'],
    ];

    it.each(HOW)(
      'gets nothing, shell or page, framing the ticket %s: both are refused',
      async (_name, how) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        try {
          const page = await context.newPage();
          for (const path of ['/', `/api/artifacts/view/${tickets['margin-none']}/evil.html`]) {
            served = [];
            await page.goto(
              `${foreignOrigin}${path}?slug=margin-none&how=${encodeURIComponent(how)}`,
            );
            /** Three frames ask: the shell, the page, and the page again with a theme. Wait for the server to have answered all three. */
            const ours = () => served.filter((a) => a.url.includes('/view/<ticket>/'));
            await until(() => ours().length >= 3, 'the three frames to be answered');
            expect(ours()).toHaveLength(3);
            /** Each was asked for as a frame of another site, and was refused. */
            for (const answer of ours()) {
              expect(answer).toMatchObject({ status: 404, dest: 'iframe', site: 'cross-site' });
            }
            expect(ours().filter((a) => a.url.includes('/index.html'))).toHaveLength(2);
            /** And a person would see nothing of the artifact in any frame. */
            for (const frame of page.frames().filter((f) => f !== page.mainFrame())) {
              expect(await shows(frame, '#mark, .sheet')).toBe(false);
            }
          }
        } finally {
          await context.close();
        }
      },
    );

    it('is refused as a frame of another site on the same host too, which is a different origin', async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        /** The ticket's own server, reached by another origin that is the same site: a different port of 127.0.0.1. */
        const sibling = express();
        sibling.get('/', (_req, res) =>
          res
            .type('html')
            .send(
              `<iframe src="${origin}/api/artifacts/view/${tickets['margin-none']}/index.html"></iframe>`,
            ),
        );
        const listener = await new Promise((resolve) => {
          const started = sibling.listen(0, '127.0.0.1', () => resolve(started));
        });
        try {
          served = [];
          await page.goto(`http://127.0.0.1:${listener.address().port}/`);
          await until(() => served.length >= 1, 'the frame to be answered');
          expect(served).toHaveLength(1);
          expect(served[0]).toMatchObject({ status: 404, dest: 'iframe', site: 'same-site' });
          for (const frame of page.frames().filter((f) => f !== page.mainFrame())) {
            expect(await shows(frame, '#mark')).toBe(false);
          }
        } finally {
          await new Promise((resolve) => listener.close(resolve));
        }
      } finally {
        await context.close();
      }
    });

    it('still opens the page on its own, in a tab, from its address (nothing frames it)', async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(`${origin}/api/artifacts/view/${tickets['margin-none']}/index.html`);
        expect(await page.textContent('#mark')).toBe('bare');
      } finally {
        await context.close();
      }
    });
  });

  describe('the public link (LOR-760), framed by a page of another site', () => {
    let foreign;
    let foreignOrigin;

    beforeAll(async () => {
      const other = express();
      other.get('/', (_req, res) => {
        const base = `${origin}${publicPath}`;
        res
          .type('html')
          .send(
            `<!doctype html><title>other</title><iframe id="shell" src="${base}/"></iframe><iframe id="page" src="${base}/index.html"></iframe>`,
          );
      });
      await new Promise((resolve) => {
        foreign = other.listen(0, resolve);
      });
      foreignOrigin = `http://localhost:${foreign.address().port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => (foreign ? foreign.close(resolve) : resolve()));
    });

    it('is refused to a frame of another site, shell and page, and shows a person nothing', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        const page = await context.newPage();
        served = [];
        await page.goto(`${foreignOrigin}/`);
        const ours = () => served.filter((a) => a.url.includes('/public/margin-none/<token>'));
        await until(() => ours().length >= 2, 'both frames to be answered');
        expect(ours()).toHaveLength(2);
        for (const answer of ours()) {
          expect(answer).toMatchObject({ status: 404, dest: 'iframe', site: 'cross-site' });
        }
        for (const frame of page.frames().filter((f) => f !== page.mainFrame())) {
          expect(await shows(frame, '#mark, .sheet')).toBe(false);
        }
      } finally {
        await context.close();
      }
    });

    it("opens on its own in a signed-out tab, in the same frame as a ticket's", async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        const page = await context.newPage();
        const response = await page.goto(`${origin}${publicPath}/`);
        expect(response.status()).toBe(200);
        await until(
          () => page.frames().some((f) => f !== page.mainFrame()),
          'the nested page frame',
        );
        const inner = page.frames().find((f) => f !== page.mainFrame());
        await inner.waitForSelector('#mark');
        expect(await inner.textContent('#mark')).toBe('bare');
        expect(await page.locator('.sheet').count()).toBe(1);
      } finally {
        await context.close();
      }
    });
  });
});

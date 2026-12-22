import path from 'path';
import { sanitizeOfficeHtml } from './html';
import { sanitizeMcpIconPath } from '~/mcp/icons';

/**
 * Every server-side path that hands text nobody here wrote to `parse5` or `domutils`: the document
 * preview (`sanitize-html`), the scraped pages of the agents' web search (`cheerio`) and the MCP
 * icon sanitizer (`jsdom`). The lockfile holds those parsers ahead of what some parents ask for.
 */

/** Not exported by `@librechat/agents`, so it is loaded from beside its entry point. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { processContent } = require(
  path.join(path.dirname(require.resolve('@librechat/agents')), 'tools/search/content.cjs'),
) as {
  processContent: (
    html: string,
    markdown: string,
  ) => {
    markdown: string;
    links: Array<{ originalUrl: string; text?: string }>;
    images: Array<{ originalUrl: string; title?: string }>;
    videos: Array<{ originalUrl: string }>;
  };
};

const PAGE = `<!DOCTYPE html>
<html lang="en">
  <head><meta charset="utf-8"><title>Opening hours</title><script>window.x = 1;</script></head>
  <body>
    <nav><a href="https://example.com/" title="Home">Home</a></nav>
    <article>
      <h1>Opening hours &amp; holidays 📅</h1>
      <p>See the <a href="https://example.com/map">map <b>and directions</b></a>.</p>
      <img src="https://example.com/front.jpg" alt="The front door">
      <table><tr><td>Monday</td><td>9 to 17</td></tr></table>
      <iframe src="https://www.youtube.com/embed/abc" title="Tour"></iframe>
    </article>
  </body>
</html>`;

/** An HTML mail as a mail client writes it: nested layout tables, a conditional comment, inline styles. */
const MAIL = `<html xmlns:o="urn:schemas-microsoft-com:office:office">
<head><style>.x{color:red}</style><!--[if mso]><xml><o:OfficeDocumentSettings/></xml><![endif]--></head>
<body bgcolor="#ffffff">
<table width="600"><tr><td style="text-align:center;color:#333">
  <table><tr><td><p class="MsoNormal">Ciao, l&#39;ordine &egrave; partito.<o:p></o:p></p></td></tr></table>
  <a href="https://example.com/track?a=1&amp;b=2" onclick="steal()">Track it</a>
  <a href="javascript:alert(1)">bad</a>
  <img src="x" onerror="alert(1)">
</td></tr></table>
<script>alert(1)</script>
</body></html>`;

describe('the HTML parsers on a real page and a real mail', () => {
  it('previews a mail as a document without its scripts and handlers', async () => {
    const clean = await sanitizeOfficeHtml(MAIL);

    expect(clean).toContain("Ciao, l'ordine è partito.");
    expect(clean).toContain('href="https://example.com/track?a=1&amp;b=2"');
    expect(clean).toContain('<td style="text-align:center">');
    expect(clean).not.toMatch(/<script|onclick|onerror|javascript:|alert\(1\)|\.x\{/);
  });

  it('previews a page as a document with its text and table', async () => {
    const clean = await sanitizeOfficeHtml(PAGE);

    expect(clean).toContain('Opening hours &amp; holidays 📅');
    expect(clean).toContain('<td>Monday</td><td>9 to 17</td>');
    expect(clean).not.toMatch(/window\.x|<iframe/);
  });

  it('reads the references of a scraped page', () => {
    const { links, images, videos, markdown } = processContent(
      PAGE,
      'See the [map](https://example.com/map) ![door](https://example.com/front.jpg)',
    );

    expect(links.map(({ originalUrl, text }) => [originalUrl, text])).toEqual([
      ['https://example.com/', 'Home'],
      ['https://example.com/map', 'map and directions'],
    ]);
    expect(images).toEqual([
      { originalUrl: 'https://example.com/front.jpg', title: 'The front door' },
    ]);
    expect(videos.map((video) => video.originalUrl)).toEqual(['https://www.youtube.com/embed/abc']);
    expect(markdown).toBe('See the [map](link#2) ![door](image#1)');
  });

  it('reads the references of a mail', () => {
    const { links } = processContent(MAIL, '');

    expect(links.map((link) => link.originalUrl)).toEqual([
      'https://example.com/track?a=1&b=2',
      'javascript:alert(1)',
    ]);
  });

  it('keeps an icon drawable after the sanitizer parsed it', () => {
    const svg =
      '<svg viewBox="0 0 8 8"><script>alert(1)</script><circle cx="4" cy="4" r="3"/></svg>';
    const icon = sanitizeMcpIconPath(`data:image/svg+xml,${encodeURIComponent(svg)}`);
    const clean = Buffer.from(icon.split(',')[1], 'base64').toString('utf-8');

    expect(clean).toContain('<circle');
    expect(clean).not.toContain('<script');
  });
});

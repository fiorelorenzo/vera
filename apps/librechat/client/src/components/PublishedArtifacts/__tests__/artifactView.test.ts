import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/ext-apps/app-bridge';
import {
  VIEW_PROTOCOL_VERSION,
  artifactResource,
  headFontFaces,
  namesOwnFiles,
} from '../inline/artifactView';

jest.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  LATEST_PROTOCOL_VERSION: jest.requireActual('@modelcontextprotocol/ext-apps')
    .LATEST_PROTOCOL_VERSION,
}));

const BASE = 'https://vera.example.test/api/artifacts/view/sketch.1.sig/';
const fonts = {
  css: '@font-face{font-family:Inter;src:url("https://vera.example.test/assets/i.woff2")}',
  sources: ['https://vera.example.test/assets/'],
};
const page = (html: string) =>
  artifactResource({ slug: 'sketch', title: 'Sketch', html, base: BASE, fonts });

describe('an artifact as a view', () => {
  it('speaks the version of the protocol the bridge speaks', () => {
    expect(VIEW_PROTOCOL_VERSION).toBe(LATEST_PROTOCOL_VERSION);
  });

  it("reaches nothing but the head's faces when the page holds all it shows", () => {
    const resource = page(
      '<!doctype html><html><head><title>x</title></head><body><a href="#a">a</a></body></html>',
    );
    expect(resource.csp).toEqual({ resourceDomains: ['https://vera.example.test/assets/'] });
    expect(resource.text).not.toContain('<base ');
    /** After the doctype, or the page would be drawn in quirks mode, and ahead of the page's own head. */
    expect(resource.text).toMatch(
      /^<!doctype html><html><head><meta charset="utf-8"><style>@font-face/,
    );
    expect(resource.text?.indexOf('ui/initialize')).toBeLessThan(resource.text!.indexOf('<title>'));
  });

  it('reaches its own ticketed directory only when the page names files of its own', () => {
    const resource = page('<p><img src="img/a.png"></p>');
    expect(resource.csp).toEqual({
      resourceDomains: ['https://vera.example.test/assets/', BASE],
      baseUriDomains: [BASE],
    });
    expect(resource.text).toContain(`<base href="${BASE}">`);
    expect(resource.csp).not.toHaveProperty('connectDomains');
    expect(resource.csp).not.toHaveProperty('frameDomains');
  });

  it('tells a file of its own from an address that stands by itself', () => {
    for (const own of [
      '<link href="style.css">',
      "<img src='./a.png'>",
      'p{background:url(a.png)}',
      '<img alt="a" src=a.png>',
      '<a href=other.html>x</a>',
      '<style>@import "x.css";</style>',
    ]) {
      expect(namesOwnFiles(own)).toBe(true);
    }
    for (const whole of [
      '<a href="https://example.com">x</a>',
      '<a href="#top">x</a>',
      '<img src="data:image/png;base64,AA==">',
      'rect{fill:url(#g)}',
      '<a href="mailto:a@example.com">x</a>',
      '<a href=https://example.com>x</a>',
      '<a href=#top>x</a>',
      '<style>@import "https://example.com/x.css";</style>',
      '<script>const src = a + b; img.src=src;</script>',
    ]) {
      expect(namesOwnFiles(whole)).toBe(false);
    }
  });

  it("takes the head's own faces, their addresses made whole", () => {
    const rule = (family: string, url: string) => ({
      cssText: `@font-face { font-family: ${family}; src: url("${url}") format("woff2"); }`,
      style: { getPropertyValue: () => family },
    });
    const faces = headFontFaces([
      {
        href: 'https://vera.example.test/assets/index.css',
        cssRules: [rule('Inter', './Inter.woff2'), rule('Comic', './c.woff2')],
      } as unknown as CSSStyleSheet,
    ]);
    expect(faces.css).toContain('url("https://vera.example.test/assets/Inter.woff2")');
    expect(faces.css).not.toContain('c.woff2');
    expect(faces.sources).toEqual(['https://vera.example.test/assets/']);
  });

  it('asks to leave full screen on a press of Escape, not on a key held down', () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(page('<p></p>').text ?? '')?.[1] ?? '';
    const sent = jest.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    new Function(script)();
    sent.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true }));
    expect(sent).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ui/request-display-mode', params: { mode: 'inline' } }),
      '*',
    );
    sent.mockRestore();
  });
});

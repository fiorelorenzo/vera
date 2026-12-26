import React from 'react';
import { render, screen } from '@testing-library/react';
import { MailFrame, mailDocument } from '../formatted';

describe('html body', () => {
  const hostile =
    '<html><head><style>p{color:red}</style><script>window.__ran = true</script></head><body>' +
    '<p>Hello <b>Anna</b>,</p><p>See <a href="https://evil.test/login?u=1">our site</a> ' +
    'or <a href="https://plain.test">https://plain.test</a>.</p>' +
    '<img src="https://tracker.test/pixel.gif" alt="">' +
    '<ul><li>one</li><li>two</li></ul><iframe src="https://frame.test"></iframe></body></html>';

  const drawn = (srcDoc: string) => new DOMParser().parseFromString(srcDoc, 'text/html').body;
  const build = (source: string, keepsBreaks = false) =>
    mailDocument(source, { image: 'image', hidden: 'hidden' }, (text) => text, keepsBreaks);

  test('is drawn as it arrives, in a sandboxed frame that runs and fetches nothing', () => {
    const fetchSpy = jest.fn();
    Object.assign(globalThis, { fetch: fetchSpy });
    const mail = build(hostile);
    render(<MailFrame srcDoc={mail?.srcDoc ?? ''} title="Message 1" />);

    const frame = screen.getByTestId('message-body-frame');
    expect(frame).toHaveAttribute('sandbox', 'allow-same-origin');
    const srcDoc = frame.getAttribute('srcdoc') as string;
    expect(srcDoc).toContain("default-src 'none'");
    const body = drawn(srcDoc);
    expect(body.querySelector('a, img, script, iframe, style, [src], [href]')).toBeNull();
    expect(body.querySelector('b')?.textContent).toBe('Anna');
    expect(body.querySelectorAll('li')).toHaveLength(2);
    expect(body.textContent).toContain('our site');
    expect(body.textContent).toContain('[image https://tracker.test/pixel.gif]');
    expect(body.textContent).not.toContain('__ran');
    expect(mail?.links).toEqual([{ text: 'our site', href: 'https://evil.test/login?u=1' }]);
    expect(Reflect.get(window, '__ran')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('keeps no style or attribute that hides a word or loads an address', () => {
    const body = drawn(
      mailDocument(
        '<p style="display:none;font-weight:bold;background:url(https://x.test/a)" hidden onclick="x()">seen</p>' +
          '<span style="font-size:0">also</span><form action="https://p.test"><input value="v">kept</form>',
        { image: 'image', hidden: 'hidden' },
        (text) => text,
      )?.srcDoc ?? '',
    );
    expect(body.innerHTML.replace(/<style>.*<\/style>/, '')).toBe(
      '<p style="font-weight: bold;" data-hidden="">seen</p><span data-hidden="">also</span>[action https://p.test] [v]kept',
    );
  });

  test('puts every word the HTML can give a recipient on the card', () => {
    const html =
      '<html><head><title>t</title></head><body>one<noscript>two</noscript><iframe>three</iframe>' +
      '<object>four</object><embed><svg><text>five</text></svg><math><mi>six</mi></math>' +
      '<audio>seven</audio><video>eight</video><canvas>nine</canvas><select><option>ten</option></select>' +
      '<textarea>eleven</textarea><button formaction="https://f.test">twelve</button><marquee>thirteen</marquee>' +
      '<input value="fourteen" placeholder="fifteen"><form action="https://post.test/x">sixteen</form>' +
      '<script>no</script><style>p{}</style><template>no</template></body></html>';
    const card = drawn(build(html)?.srcDoc ?? '').textContent ?? '';
    const source = new DOMParser().parseFromString(html, 'text/html');
    const walker = source.createTreeWalker(source.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node != null; node = walker.nextNode()) {
      const parent = (node as Text).parentElement?.tagName.toUpperCase() ?? '';
      if (!['SCRIPT', 'STYLE', 'TEMPLATE'].includes(parent)) {
        expect(card).toContain(node.nodeValue);
      }
    }
    for (const words of [
      '[fourteen]',
      '[fifteen]',
      '[action https://post.test/x]',
      'https://f.test',
    ]) {
      expect(card).toContain(words);
    }
  });

  test('marks what the mail itself hides, and leaves the rest unmarked', () => {
    const hidden = [
      '<p style="display:none">a</p>',
      '<p hidden>b</p>',
      '<span style="font-size:0">c</span>',
      '<p style="color:#ffffff">d</p>',
      '<div style="background-color:black"><font color="black">e</font></div>',
      '<style>.x{visibility:hidden}</style><p class="x">f</p>',
    ];
    for (const html of hidden) {
      const mail = build(html);
      expect([html, mail?.hidden]).toEqual([html, true]);
      expect(drawn(mail?.srcDoc ?? '').querySelector('[data-hidden]')).not.toBeNull();
    }
    expect(
      build('<p style="color:red">seen</p><div style="background:black;color:white">too</div>')
        ?.hidden,
    ).toBe(false);
  });

  test('keeps the line breaks of a message that is not a mail', () => {
    expect(build('<b>one</b>\ntwo', true)?.srcDoc).toContain('body{white-space:pre-wrap}');
    expect(build('<p>a</p>')?.srcDoc).not.toContain('pre-wrap');
  });
});

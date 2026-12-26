/**
 * TENANT-ONLY. An artifact's page as a view of the MCP Apps runtime (`docs/develop/head/artifacts.md`, "In the chat"). The page is an agent's and
 * knows nothing of MCP Apps, so the head puts into it the few lines that speak the protocol for it: the handshake, its height, the head's
 * theme, links and Escape. It runs where every view runs, in the opaque frame of the sandbox origin, under a policy that lets it reach
 * nothing but its own files and the head's faces.
 */
import type { UIResource } from 'librechat-data-provider';

/** The protocol version the head's bridge speaks (`@modelcontextprotocol/ext-apps`, `LATEST_PROTOCOL_VERSION`; a spec holds them equal). */
export const VIEW_PROTOCOL_VERSION = '2026-01-26';

/** The faces the head's theme names. */
const FAMILIES = ['Inter', 'Roboto Mono'];

export interface FontFaces {
  css: string;
  /** The directories the faces are served from, which the view's policy must allow. */
  sources: string[];
}

/** The head's own `@font-face` rules, their addresses made absolute: a view has an origin of its own and no stylesheet of the head's. */
export function headFontFaces(sheets: ArrayLike<CSSStyleSheet> = document.styleSheets): FontFaces {
  const rules: string[] = [];
  const sources = new Set<string>();
  for (const sheet of Array.from(sheets)) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(list)) {
      const family = (rule as CSSFontFaceRule).style?.getPropertyValue('font-family') ?? '';
      if (
        !rule.cssText.startsWith('@font-face') ||
        !FAMILIES.includes(family.replace(/["']/g, ''))
      ) {
        continue;
      }
      rules.push(
        rule.cssText.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (_match, address: string) => {
          const url = new URL(address, sheet.href ?? window.location.href);
          sources.add(new URL('.', url).href);
          return `url("${url.href}")`;
        }),
      );
    }
  }
  return { css: rules.join(''), sources: [...sources] };
}

/** An address that stands by itself: a scheme, a host, or a fragment of the page. */
const WHOLE = String.raw`(?:[a-z][a-z0-9+.-]*:|\/\/|#)`;

/** A quoted attribute, an unquoted one (inside a tag, so a script's own `src = x` is not one), `url()` and `@import`. */
const OWN_FILE = [
  String.raw`\s(?:src|href|poster|srcset)\s*=\s*["'](?!${WHOLE}|["'])`,
  String.raw`<[a-z][^<>]*\s(?:src|href|poster|srcset)=(?!${WHOLE}|["'\s>])`,
  String.raw`url\(\s*["']?(?!${WHOLE}|["')])`,
  String.raw`@import\s+["'](?!${WHOLE}|["'])`,
].map((source) => new RegExp(source, 'i'));

/** Whether the page names a file of its own artifact. */
export function namesOwnFiles(html: string): boolean {
  return OWN_FILE.some((pattern) => pattern.test(html));
}

/** What the page's own CSS overrides: every selector but the margin's has no weight. */
const BASE_CSS =
  'html,body{margin:0!important}' +
  ':where(html){background:var(--color-background-primary);color:var(--color-text-primary);font-family:var(--font-sans,sans-serif)}' +
  ':where(code,pre,kbd){font-family:var(--font-mono,monospace)}';

/**
 * The view's half of the protocol, run before the page's own scripts. It takes messages from its parent alone (the sandbox proxy, which
 * takes them from the head alone). A link to the web is the head's to open; `#` links scroll, since with a `<base>` they would leave the
 * page; Escape asks the head for the inline view again.
 */
const VIEW_SCRIPT = `(()=>{
let id=1,last=-1,queued=false;
const send=(message)=>parent.postMessage({jsonrpc:'2.0',...message},'*');
const request=(method,params)=>send({id:++id,method,params});
const apply=(context)=>{
const root=document.documentElement;
if(context?.theme)root.style.colorScheme=context.theme;
for(const [name,value] of Object.entries(context?.styles?.variables??{}))if(value)root.style.setProperty(name,value);
};
addEventListener('message',(event)=>{
if(event.source!==parent)return;
const message=event.data;
if(message?.id===1&&message.result){apply(message.result.hostContext);send({method:'ui/notifications/initialized',params:{}});start()}
else if(message?.method==='ui/notifications/host-context-changed')apply(message.params);
else if(message?.method==='ui/resource-teardown'||message?.method==='ping')send({id:message.id,result:{}});
});
const measure=()=>{queued=false;const d=document.documentElement,b=document.body;if(!b)return;
let h=Math.max(b.getBoundingClientRect().bottom+scrollY,b.scrollHeight>b.clientHeight+1?b.scrollHeight:0);
h=Math.ceil(h);if(h<=0||h===last)return;last=h;send({method:'ui/notifications/size-changed',params:{height:h}})};
const queue=()=>{if(!queued){queued=true;requestAnimationFrame(measure)}};
const start=()=>{const watch=()=>{const o=new ResizeObserver(queue);o.observe(document.documentElement);o.observe(document.body);queue()};
if(document.body)watch();else addEventListener('DOMContentLoaded',watch);addEventListener('load',queue)};
addEventListener('click',(event)=>{
const link=event.target?.closest?.('a[href]');
if(!link||event.defaultPrevented)return;
const href=link.getAttribute('href');
if(href.startsWith('#')){event.preventDefault();document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView()}
else if(/^https?:/i.test(link.href)){event.preventDefault();request('ui/open-link',{url:link.href})}
});
addEventListener('keydown',(event)=>{if(event.key==='Escape'&&!event.repeat&&!event.defaultPrevented)request('ui/request-display-mode',{mode:'inline'})});
send({id:1,method:'ui/initialize',params:{appInfo:{name:'artifact',version:'1'},appCapabilities:{},protocolVersion:'${VIEW_PROTOCOL_VERSION}'}});
})()`;

/** Where the head's lines go: after the doctype and the opening tags, never before the doctype (quirks mode). */
const PROLOG =
  /^\uFEFF?(?:\s|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?(?:\s|<!--[\s\S]*?-->)*(?:<html(?:\s[^>]*)?>)?(?:\s|<!--[\s\S]*?-->)*(?:<head(?:\s[^>]*)?>)?/i;

export interface ArtifactPage {
  slug: string;
  title: string;
  html: string;
  /** The ticketed directory of the artifact, absolute and ending in `/`. */
  base: string;
  fonts: FontFaces;
}

/**
 * The page as the resource the frame draws. The policy it declares is the whole of what the view may reach, on top of the runtime's own
 * defaults (no connection, no frame, no form target): the head's faces and, only for a page that names files of its own, the artifact's
 * ticketed directory.
 */
export function artifactResource({ slug, title, html, base, fonts }: ArtifactPage): UIResource {
  const own = namesOwnFiles(html);
  const at = PROLOG.exec(html)?.[0].length ?? 0;
  const added =
    '<meta charset="utf-8">' +
    (own ? `<base href="${base.replace(/"/g, '%22')}">` : '') +
    `<style>${fonts.css}${BASE_CSS}</style><script>${VIEW_SCRIPT}</script>`;
  const resourceDomains = [...fonts.sources, ...(own ? [base] : [])];
  return {
    resourceId: `artifact:${slug}`,
    uri: `ui://artifacts/${slug}`,
    mimeType: 'text/html;profile=mcp-app',
    serverName: 'artifacts',
    toolName: title,
    text: html.slice(0, at) + added + html.slice(at),
    csp: {
      ...(resourceDomains.length > 0 && { resourceDomains }),
      ...(own && { baseUriDomains: [base] }),
    },
  };
}

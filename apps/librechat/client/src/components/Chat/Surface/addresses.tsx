/**
 * TENANT-ONLY. An address written in a card is a link named by its site: `https` or `http` only, no credentials, opened in a new tab.
 * Nothing is fetched until the person follows it.
 */
import { Fragment } from 'react';
import type { ReactNode } from 'react';

const ADDRESS = /https?:\/\/[^\s<>"'`|]+/gi;
const CLOSERS: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

/** The name of the site an address goes to, or null when it is not one a card links. */
export function siteName(address: string): string | null {
  try {
    const url = new URL(address);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return null;
    }
    return url.hostname.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

const count = (text: string, mark: string): number => text.split(mark).length - 1;

/** The address without the punctuation of the sentence around it; a bracket the address opened stays. */
function trimmed(found: string): string {
  let address = found;
  while (address.length > 0) {
    const last = address.slice(-1);
    const opener = CLOSERS[last];
    const unmatched = opener != null && count(address, last) > count(address, opener);
    if (!unmatched && !'.,;:!?*_~'.includes(last)) {
      break;
    }
    address = address.slice(0, -1);
  }
  return address;
}

export type AddressPart = string | { href: string; site: string };

/** A text cut into its words and the addresses in it. */
export function splitAddresses(text: string): AddressPart[] {
  const parts: AddressPart[] = [];
  let taken = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const href = trimmed(match[0]);
    const site = siteName(href);
    if (site == null) {
      continue;
    }
    if (match.index > taken) {
      parts.push(text.slice(taken, match.index));
    }
    parts.push({ href, site });
    taken = match.index + href.length;
  }
  if (taken < text.length) {
    parts.push(text.slice(taken));
  }
  return parts;
}

export function AddressLink({ href, site }: { href: string; site: string }): ReactNode {
  return (
    <a
      href={href}
      title={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-text-primary focus-visible:ring-ring-primary rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
    >
      {site}
    </a>
  );
}

const MAX_SEGMENT_CHARS = 24;

/** The site and, when the address has one, the start of its path: `example.com/listing…`. */
export function shortAddress(href: string, site: string): string {
  const { pathname, search, hash } = new URL(href);
  const segments = pathname.split('/').filter(Boolean);
  const [first] = segments;
  if (first == null) {
    return site;
  }
  const long = first.length > MAX_SEGMENT_CHARS;
  const more = long || segments.length > 1 || search !== '' || hash !== '';
  return `${site}/${long ? first.slice(0, MAX_SEGMENT_CHARS) : first}${more ? '…' : ''}`;
}

/**
 * Plain words of a card with their addresses as links. With `path`, as in a fact or a table cell where several addresses of one site
 * sit side by side, a link also says where on the site it goes.
 */
export default function LinkedText({ text, path }: { text: string; path?: boolean }): ReactNode {
  return splitAddresses(text).map((part, index) => {
    if (typeof part === 'string') {
      return <Fragment key={index}>{part}</Fragment>;
    }
    const site = path === true ? shortAddress(part.href, part.site) : part.site;
    return <AddressLink key={index} href={part.href} site={site} />;
  });
}

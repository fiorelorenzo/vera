/**
 * The head's proxy for a surface's remote picture: `https` only, never a private address, three redirects checked one by one, a
 * raster image of at most 5 MB, and no cookie or header of the person's goes with it.
 */
import axios from 'axios';
import type { AxiosRequestConfig } from 'axios';
import { applySSRFSafeAgentIfDirect } from '../auth';

export const SURFACE_IMAGE_MAX_BYTES: number = 5 * 1024 * 1024;
/** A small file can decode into gigabytes: past this many pixels the header alone refuses it. */
export const SURFACE_IMAGE_MAX_PIXELS: number = 40_000_000;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

export interface SurfaceImage {
  type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/avif';
  data: Buffer;
}

/** The type the bytes themselves say, never the server's header; anything else (an SVG, a page) is not a picture here. */
export function sniffImage(data: Buffer): SurfaceImage['type'] | null {
  if (data.length < 12) {
    return null;
  }
  if (data.readUInt32BE(0) === 0x89504e47) {
    return 'image/png';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  const head = data.toString('latin1', 0, 12);
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) {
    return 'image/gif';
  }
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') {
    return 'image/webp';
  }
  return head.slice(4) === 'ftypavif' ? 'image/avif' : null;
}

/** Width times height as the header states them, or null when it states none. */
export function imagePixels(data: Buffer, type: SurfaceImage['type']): number | null {
  if (type === 'image/png') {
    return data.length >= 24 && data.toString('latin1', 12, 16) === 'IHDR'
      ? data.readUInt32BE(16) * data.readUInt32BE(20)
      : null;
  }
  if (type === 'image/gif') {
    return data.readUInt16LE(6) * data.readUInt16LE(8);
  }
  if (type === 'image/webp') {
    const chunk = data.toString('latin1', 12, 16);
    if (chunk === 'VP8 ' && data.length >= 30) {
      return (data.readUInt16LE(26) & 0x3fff) * (data.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === 'VP8L' && data.length >= 25) {
      const bits = data.readUInt32LE(21);
      return ((bits & 0x3fff) + 1) * (((bits >>> 14) & 0x3fff) + 1);
    }
    return chunk === 'VP8X' && data.length >= 30
      ? (data.readUIntLE(24, 3) + 1) * (data.readUIntLE(27, 3) + 1)
      : null;
  }
  if (type === 'image/avif') {
    let largest: number | null = null;
    for (let at = data.indexOf('ispe'); at >= 0; at = data.indexOf('ispe', at + 4)) {
      if (at + 16 <= data.length) {
        largest = Math.max(largest ?? 0, data.readUInt32BE(at + 8) * data.readUInt32BE(at + 12));
      }
    }
    return largest;
  }
  /** JPEG: the first start-of-frame marker. */
  let at = 2;
  while (at + 9 <= data.length) {
    if (data[at] !== 0xff) {
      return null;
    }
    const marker = data[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return data.readUInt16BE(at + 5) * data.readUInt16BE(at + 7);
    }
    at += 2 + data.readUInt16BE(at + 2);
  }
  return null;
}

/** The picture of these bytes when the head serves it: a raster type of its own saying, at most 5 MB and 40 million pixels. */
export function surfaceImageOf(data: Buffer): SurfaceImage | null {
  const type = data.length <= SURFACE_IMAGE_MAX_BYTES ? sniffImage(data) : null;
  const pixels = type == null ? null : imagePixels(data, type);
  return type == null || pixels == null || pixels > SURFACE_IMAGE_MAX_PIXELS
    ? null
    : { type, data };
}

/** A redirect led off the addresses the caller may follow by itself: only the person's press goes there. */
export class UnlistedRedirectError extends Error {}

export async function fetchSurfaceImage(
  url: string,
  {
    allowedAddresses,
    mayFollow,
  }: {
    allowedAddresses?: string[] | null;
    /** Asked for each address a redirect names, before anything is sent to it; absent, every one is followed. */
    mayFollow?: (next: string) => boolean;
  } = {},
): Promise<SurfaceImage | null> {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(target);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    const config: AxiosRequestConfig = {
      responseType: 'arraybuffer',
      timeout: TIMEOUT_MS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      maxContentLength: SURFACE_IMAGE_MAX_BYTES,
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/avif,image/gif' },
      validateStatus: (status) => status >= 200 && status < 400,
      /** A proxy from the environment would connect for us, past the address check. */
      proxy: false,
    };
    applySSRFSafeAgentIfDirect(config, target, allowedAddresses);
    const response = await axios.get<ArrayBuffer>(target, config);
    if (response.status >= 300) {
      const location = response.headers.location;
      if (typeof location !== 'string') {
        return null;
      }
      target = new URL(location, target).href;
      if (mayFollow != null && !mayFollow(target)) {
        throw new UnlistedRedirectError('a redirect leads to a host the connector does not list');
      }
      continue;
    }
    return surfaceImageOf(Buffer.from(response.data));
  }
  return null;
}

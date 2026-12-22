/**
 * The head's proxy for a surface's remote picture: `https` only, never a private address, three redirects checked one by one, a
 * raster image of at most 5 MB, and no cookie or header of the person's goes with it.
 */
import axios from 'axios';
import type { AxiosRequestConfig } from 'axios';
import { applySSRFSafeAgentIfDirect } from '../auth';

export const SURFACE_IMAGE_MAX_BYTES: number = 5 * 1024 * 1024;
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

export async function fetchSurfaceImage(
  url: string,
  allowedAddresses?: string[] | null,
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
      continue;
    }
    const data = Buffer.from(response.data);
    const type = data.length <= SURFACE_IMAGE_MAX_BYTES ? sniffImage(data) : null;
    return type == null ? null : { type, data };
  }
  return null;
}
